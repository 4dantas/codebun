#!/usr/bin/env bash
set -euo pipefail
umask 077

if [[ $# != 3 || ! $1 =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]*$ || ! $2 =~ ^[0-9]{1,5}$ ]] || (( 10#$2 < 1 || 10#$2 > 65535 )); then
    echo 'Usage: bash desktop/scripts/pair-browser.sh HOST PORT NEW_DIRECTORY' >&2
    exit 1
fi

hostname=$1
port=$((10#$2))
mkdir -- "$3"
cd -- "$3"
mkdir server client
temporary=$(mktemp -d)
trap 'rm -rf -- "$temporary"' EXIT
key_options=(-newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes)
openssl req -x509 "${key_options[@]}" -days 365 -subj '/CN=CodeBun browser pairing' \
    -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' \
    -keyout "$temporary/ca.key" -out "$temporary/ca.pem"
issue_certificate() {
    local role=$1
    local extensions="$temporary/$role.ext"
    printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=%sAuth\n' "$role" > "$extensions"
    if [[ $role == server ]]; then
        local kind=DNS
        if [[ $hostname =~ ^[0-9.]+$ ]]; then kind=IP; fi
        printf 'subjectAltName=%s:%s\n' "$kind" "$hostname" >> "$extensions"
    fi
    openssl req -new "${key_options[@]}" -subj "/CN=CodeBun browser $role" \
        -keyout "$role/key.pem" -out "$temporary/$role.csr"
    openssl x509 -req -in "$temporary/$role.csr" -CA "$temporary/ca.pem" -CAkey "$temporary/ca.key" \
        -CAcreateserial -days 90 -extfile "$extensions" -out "$role/cert.pem"
    cp "$temporary/ca.pem" "$role/ca.pem"
}
issue_certificate server
issue_certificate client
printf 'wss://%s:%s\n' "$hostname" "$port" > client/worker
