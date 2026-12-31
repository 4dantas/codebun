from pathlib import Path


def read_marked_processes(marker, *, memory=False):
    process_samples = []
    for process_directory in Path("/proc").iterdir():
        if not process_directory.name.isdigit():
            continue
        try:
            if marker not in (process_directory / "environ").read_bytes().split(b"\0"):
                continue
            stat = (process_directory / "stat").read_text()
            name, stat_fields = stat[stat.find("(") + 1:].rsplit(")", 1)
            fields_after_process_name = stat_fields.split()
            if fields_after_process_name[0] == "Z":
                continue
            process_sample = dict(pid=int(process_directory.name), name=name, ppid=int(fields_after_process_name[1]), start_ticks=int(fields_after_process_name[19]),
                       utime=int(fields_after_process_name[11]), stime=int(fields_after_process_name[12]))
            if memory:
                pss_line = next(line for line in (process_directory / "smaps_rollup").read_text().splitlines()
                           if line.startswith("Pss:"))
                process_sample["pss_kib"] = int(pss_line.split()[1])
            process_samples.append(process_sample)
        except (OSError, ProcessLookupError):
            continue
    return sorted(process_samples, key=lambda process_sample: process_sample["pid"])


def process_identity(process_sample):
    return process_sample["pid"], process_sample["start_ticks"]


def sample_app_processes(marker, pid, *, memory=False):
    rows = read_marked_processes(marker, memory=memory)
    if not any(row["pid"] == pid for row in rows):
        raise RuntimeError(f"native UI process {pid} missing from /proc sample")
    return rows
