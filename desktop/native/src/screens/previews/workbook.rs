use std::path::Path;

use calamine::{Data, Reader, open_workbook_auto};

use super::table::Sheet;

pub fn read(path: &Path) -> Result<Vec<Sheet>, String> {
    let mut workbook = open_workbook_auto(path).map_err(|error| error.to_string())?;
    workbook
        .sheet_names()
        .into_iter()
        .map(|name| {
            let range = workbook.worksheet_range(&name).map_err(|error| error.to_string())?;
            let mut rows = range.rows().map(|row| row.iter().map(cell_text).collect::<Vec<_>>());
            let header = rows.next().unwrap_or_default();
            Ok(Sheet { name, header, rows: rows.collect() })
        })
        .collect()
}

fn cell_text(cell: &Data) -> String {
    match cell {
        Data::DateTime(moment) if moment.is_datetime() => {
            let (year, month, day, hour, minute, second, _) = moment.to_ymd_hms_milli();
            let date = format!("{year:04}-{month:02}-{day:02}");
            match (hour, minute, second) {
                (0, 0, 0) => date,
                _ => format!("{date} {hour:02}:{minute:02}:{second:02}"),
            }
        }
        other => other.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    #[test]
    fn reads_every_sheet_of_xlsx_and_xls() {
        for fixture in ["sample.xlsx", "sample.xls"] {
            let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures").join(fixture);
            let sheets = super::read(&path).unwrap();
            let names: Vec<_> = sheets.iter().map(|sheet| sheet.name.as_str()).collect();
            assert_eq!(names, ["Vendas", "Resumo"], "{fixture}");
            assert_eq!(sheets[0].header, ["produto", "qtd", "data"], "{fixture}");
            assert_eq!(sheets[0].rows, [vec!["Maçã", "3", "2026-12-14"], vec!["Pera", "2.5", ""]], "{fixture}");
            assert_eq!(sheets[1].rows, [vec!["5.5"]], "{fixture}");
        }
    }
}
