#!/bin/sh
pid=$1; seconds=${2:-10}; hz=$(getconf CLK_TCK); tmp=$(mktemp)
trap 'rm -f "$tmp" "$tmp.0" "$tmp.1"' EXIT
snap() {
  for task in /proc/"$pid"/task/*; do
    awk -v tid="${task##*/}" '{ rest = $0; sub(/^[0-9]+ \(/, "", rest); name = rest; sub(/\).*/, "", name)
      sub(/.*\) /, "", rest); split(rest, f, " "); print tid, f[12] + f[13], name }' "$task/stat" 2>/dev/null
  done
}
snap > "$tmp.0"; sleep "$seconds"; snap > "$tmp.1"
awk -v hz="$hz" -v s="$seconds" 'NR == FNR { was[$1] = $2; next }
  { name = $3; for (i = 4; i <= NF; i++) name = name " " $i; used[name] += ($2 - was[$1]) / hz; total += ($2 - was[$1]) / hz }
  END { for (name in used) if (used[name] > 0) printf "%6.2f%%  %s\n", used[name] * 100 / s, name
        printf "%6.2f%%  TOTAL\n", total * 100 / s }' "$tmp.0" "$tmp.1" | sort -rn | head -12
