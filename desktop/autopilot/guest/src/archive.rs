use std::ffi::OsStr;
use std::fs::{self, OpenOptions, Permissions};
use std::io::{self, ErrorKind, Read};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};

const BLOCK_BYTES: usize = 512;
const MAX_METADATA_BYTES: u64 = 64 * 1024;

fn invalid_archive() -> io::Error {
    ErrorKind::InvalidData.into()
}

pub(crate) fn archive_path(name: &[u8]) -> io::Result<PathBuf> {
    let mut relative = PathBuf::new();
    if name.is_empty() || name.contains(&0) {
        return Err(invalid_archive());
    }
    for component in Path::new(OsStr::from_bytes(name)).components() {
        match component {
            Component::CurDir => {}
            Component::Normal(segment) => relative.push(segment),
            _ => return Err(invalid_archive()),
        }
    }
    Ok(relative)
}

struct Header {
    name: Vec<u8>,
    kind: u8,
    size: u64,
    mode: u32,
}

impl Header {
    fn parse(block: &[u8; BLOCK_BYTES]) -> io::Result<Self> {
        let checksum = octal(&block[148..156])?;
        let actual = block[..148]
            .iter()
            .chain(&block[156..])
            .map(|byte| u64::from(*byte))
            .sum::<u64>();
        if checksum != actual + 8 * u64::from(b' ') {
            return Err(invalid_archive());
        }
        let mut name = Vec::new();
        if &block[257..263] == b"ustar\0" {
            let prefix = terminated(&block[345..500]);
            if !prefix.is_empty() {
                name.extend_from_slice(prefix);
                name.push(b'/');
            }
        }
        name.extend_from_slice(terminated(&block[..100]));
        Ok(Self {
            name,
            kind: block[156],
            size: octal(&block[124..136])?,
            mode: octal(&block[100..108])? as u32,
        })
    }
}

fn terminated(bytes: &[u8]) -> &[u8] {
    bytes.split(|byte| *byte == 0).next().unwrap_or_default()
}

fn octal(bytes: &[u8]) -> io::Result<u64> {
    let number = std::str::from_utf8(terminated(bytes))
        .map_err(|_| invalid_archive())?
        .trim();
    u64::from_str_radix(number, 8).map_err(|_| invalid_archive())
}

#[derive(Default)]
struct EntryMetadata {
    name: Option<Vec<u8>>,
    size: Option<u64>,
}

impl EntryMetadata {
    fn read_pax(&mut self, mut records: &[u8]) -> io::Result<()> {
        while !records.is_empty() {
            let space = records
                .iter()
                .position(|byte| *byte == b' ')
                .ok_or_else(invalid_archive)?;
            let length: usize = std::str::from_utf8(&records[..space])
                .map_err(|_| invalid_archive())?
                .parse()
                .map_err(|_| invalid_archive())?;
            if length <= space + 2 || length > records.len() || records[length - 1] != b'\n' {
                return Err(invalid_archive());
            }
            let record = &records[space + 1..length - 1];
            let equals = record
                .iter()
                .position(|byte| *byte == b'=')
                .ok_or_else(invalid_archive)?;
            self.read_pax_attribute(&record[..equals], &record[equals + 1..])?;
            records = &records[length..];
        }
        Ok(())
    }

    fn read_pax_attribute(&mut self, key: &[u8], attribute: &[u8]) -> io::Result<()> {
        match key {
            b"path" => self.name = Some(attribute.to_vec()),
            b"size" => {
                self.size = Some(
                    std::str::from_utf8(attribute)
                        .map_err(|_| invalid_archive())?
                        .parse()
                        .map_err(|_| invalid_archive())?,
                )
            }
            _ if key.starts_with(b"GNU.sparse") => return Err(invalid_archive()),
            _ => {}
        }
        Ok(())
    }
}

pub(crate) fn unpack_archive(mut reader: impl Read, destination: &Path) -> io::Result<()> {
    let mut metadata = EntryMetadata::default();
    let mut block = [0; BLOCK_BYTES];
    loop {
        reader.read_exact(&mut block)?;
        if is_zero_block(&block) {
            if metadata.name.is_some() || metadata.size.is_some() {
                return Err(invalid_archive());
            }
            return finish_archive(reader);
        }
        let header = Header::parse(&block)?;
        let size = match header.kind {
            b'L' | b'x' => read_metadata(&mut reader, header, &mut metadata)?,
            _ => unpack_entry(
                &mut reader,
                destination,
                header,
                std::mem::take(&mut metadata),
            )?,
        };
        let padding = (BLOCK_BYTES - size as usize % BLOCK_BYTES) % BLOCK_BYTES;
        reader.read_exact(&mut block[..padding])?;
    }
}

fn read_metadata(
    reader: &mut impl Read,
    header: Header,
    metadata: &mut EntryMetadata,
) -> io::Result<u64> {
    if header.size > MAX_METADATA_BYTES {
        return Err(invalid_archive());
    }
    let mut bytes = vec![0; header.size as usize];
    reader.read_exact(&mut bytes)?;
    if header.kind == b'L' {
        metadata.name = Some(terminated(&bytes).to_vec());
    } else {
        metadata.read_pax(&bytes)?;
    }
    Ok(header.size)
}

fn unpack_entry(
    reader: &mut impl Read,
    destination: &Path,
    header: Header,
    metadata: EntryMetadata,
) -> io::Result<u64> {
    let relative = archive_path(metadata.name.as_deref().unwrap_or(&header.name))?;
    let size = metadata.size.unwrap_or(header.size);
    let path = destination.join(&relative);
    match header.kind {
        b'5' if size == 0 => fs::create_dir_all(path)?,
        0 | b'0' if !relative.as_os_str().is_empty() => {
            fs::create_dir_all(path.parent().ok_or_else(invalid_archive)?)?;
            let mut file = OpenOptions::new()
                .create(true)
                .truncate(true)
                .write(true)
                .mode(0o600)
                .open(path)?;
            if io::copy(&mut reader.take(size), &mut file)? != size {
                return Err(ErrorKind::UnexpectedEof.into());
            }
            file.set_permissions(Permissions::from_mode(0o644 | header.mode & 0o111))?;
        }
        _ => return Err(invalid_archive()),
    }
    Ok(size)
}

fn is_zero_block(block: &[u8]) -> bool {
    block.iter().all(|byte| *byte == 0)
}

fn finish_archive(mut reader: impl Read) -> io::Result<()> {
    let mut block = [0; BLOCK_BYTES];
    reader.read_exact(&mut block)?;
    if !is_zero_block(&block) {
        return Err(invalid_archive());
    }
    loop {
        let length = reader.read(&mut block)?;
        if length == 0 {
            return Ok(());
        }
        if !is_zero_block(&block[..length]) {
            return Err(invalid_archive());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tar_entry(name: &[u8], kind: u8, content: &[u8]) -> Vec<u8> {
        let mut block = [0; BLOCK_BYTES];
        block[..name.len()].copy_from_slice(name);
        block[100..108].copy_from_slice(b"0000755\0");
        block[124..136].copy_from_slice(format!("{:011o}\0", content.len()).as_bytes());
        block[148..156].fill(b' ');
        block[156] = kind;
        let checksum = block.iter().map(|byte| u32::from(*byte)).sum::<u32>();
        block[148..156].copy_from_slice(format!("{checksum:06o}\0 ").as_bytes());
        let mut archive = block.to_vec();
        archive.extend_from_slice(content);
        archive.resize(
            archive.len().next_multiple_of(BLOCK_BYTES) + 2 * BLOCK_BYTES,
            0,
        );
        archive
    }

    #[test]
    fn accepts_project_paths_and_rejects_absolute_parent_and_null_paths() {
        assert_eq!(
            archive_path(b"./docs/readme").unwrap(),
            Path::new("docs/readme")
        );
        for name in [
            b"/etc/shadow".as_slice(),
            b"good/../bad",
            b"../outside",
            b"a\0b",
            b"",
        ] {
            assert!(archive_path(name).is_err());
        }
    }

    #[test]
    fn rejects_links_devices_traversal_bad_checksums_and_truncation() {
        let destination = Path::new("/nonexistent");
        for kind in [b'1', b'2', b'3', b'4', b'6', b'S'] {
            assert!(
                unpack_archive(tar_entry(b"entry", kind, b"").as_slice(), destination).is_err()
            );
        }
        assert!(unpack_archive(tar_entry(b"../entry", b'0', b"").as_slice(), destination).is_err());
        let mut archive = tar_entry(b"entry", b'2', b"");
        archive[1] = b'x';
        assert!(Header::parse(archive[..BLOCK_BYTES].try_into().unwrap()).is_err());
        assert!(unpack_archive(&archive[..100], destination).is_err());
    }

    #[test]
    fn reads_pax_paths_and_rejects_sparse_members() {
        let mut metadata = EntryMetadata::default();
        metadata.read_pax(b"14 path=a/b/c\n").unwrap();
        assert_eq!(metadata.name.as_deref(), Some(b"a/b/c".as_slice()));
        assert!(metadata.read_pax(b"18 GNU.sparse.x=1\n").is_err());
    }
}
