#!/usr/bin/env python3
"""
Build an architecture-independent OpenWrt 24.10 .ipk package (including compiled
zh-cn .lmo translations) directly on Windows/Linux/macOS with zero external deps.

Usage:
  python3 build_ipk.py                       # Build .ipk in repo root
  python3 build_ipk.py --out-dir dist-ipk    # Build .ipk into dist-ipk/
  python3 build_ipk.py --lmo-only out.lmo    # Compile only zh-cn .lmo file
"""

import argparse
import io
import re
import struct
import tarfile
import time
from pathlib import Path

PKG_NAME = "luci-app-taskmanager"
PKG_RELEASE = "1"

ROOT = Path(__file__).resolve().parent


def read_pkg_version() -> str:
    ver_file = ROOT / "VERSION"
    if ver_file.exists():
        v = ver_file.read_text(encoding="utf-8").strip()
        if v:
            return v
    return "1.0.0"


def sfh_hash(data: bytes) -> int:
    """Exact Paul Hsieh SuperFastHash matching OpenWrt luci-base lmo.c."""
    length = len(data)
    if length == 0:
        return 0

    h = length & 0xFFFFFFFF
    rem = length & 3
    n = length >> 2
    idx = 0

    while n > 0:
        h = (h + (data[idx] | (data[idx + 1] << 8))) & 0xFFFFFFFF
        tmp = ((((data[idx + 2] | (data[idx + 3] << 8)) << 11) & 0xFFFFFFFF) ^ h) & 0xFFFFFFFF
        h = (((h << 16) & 0xFFFFFFFF) ^ tmp) & 0xFFFFFFFF
        idx += 4
        h = (h + (h >> 11)) & 0xFFFFFFFF
        n -= 1

    if rem == 3:
        h = (h + (data[idx] | (data[idx + 1] << 8))) & 0xFFFFFFFF
        h = (h ^ ((h << 16) & 0xFFFFFFFF)) & 0xFFFFFFFF
        sbyte = data[idx + 2] - 256 if data[idx + 2] >= 128 else data[idx + 2]
        h = (h ^ ((sbyte << 18) & 0xFFFFFFFF)) & 0xFFFFFFFF
        h = (h + (h >> 11)) & 0xFFFFFFFF
    elif rem == 2:
        h = (h + (data[idx] | (data[idx + 1] << 8))) & 0xFFFFFFFF
        h = (h ^ ((h << 11) & 0xFFFFFFFF)) & 0xFFFFFFFF
        h = (h + (h >> 17)) & 0xFFFFFFFF
    elif rem == 1:
        sbyte = data[idx] - 256 if data[idx] >= 128 else data[idx]
        h = (h + sbyte) & 0xFFFFFFFF
        h = (h ^ ((h << 10) & 0xFFFFFFFF)) & 0xFFFFFFFF
        h = (h + (h >> 1)) & 0xFFFFFFFF

    # Avalanche
    h = (h ^ ((h << 3) & 0xFFFFFFFF)) & 0xFFFFFFFF
    h = (h + (h >> 5)) & 0xFFFFFFFF
    h = (h ^ ((h << 4) & 0xFFFFFFFF)) & 0xFFFFFFFF
    h = (h + (h >> 17)) & 0xFFFFFFFF
    h = (h ^ ((h << 25) & 0xFFFFFFFF)) & 0xFFFFFFFF
    h = (h + (h >> 6)) & 0xFFFFFFFF
    return h


def unescape_po(s: str) -> str:
    return (
        s.replace(r"\\", "\\")
        .replace(r'\"', '"')
        .replace(r"\n", "\n")
        .replace(r"\t", "\t")
        .replace(r"\r", "\r")
    )


def parse_po(po_text: str) -> list[tuple[str, str]]:
    entries: list[tuple[str, str]] = []
    cur_key: list[str] | None = None
    cur_val: list[str] | None = None
    mode = None

    def flush():
        nonlocal cur_key, cur_val
        if cur_key is not None and cur_val is not None:
            k = "".join(cur_key)
            v = "".join(cur_val)
            if k and v:
                entries.append((k, v))
        cur_key = None
        cur_val = None

    for raw in po_text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        m = re.match(r'^msgid\s+"(.*)"$', line)
        if m:
            flush()
            cur_key = [unescape_po(m.group(1))]
            cur_val = None
            mode = "id"
            continue
        m = re.match(r'^msgstr\s+"(.*)"$', line)
        if m:
            cur_val = [unescape_po(m.group(1))]
            mode = "str"
            continue
        m = re.match(r'^"(.*)"$', line)
        if m:
            txt = unescape_po(m.group(1))
            if mode == "id" and cur_key is not None:
                cur_key.append(txt)
            elif mode == "str" and cur_val is not None:
                cur_val.append(txt)
    flush()
    return entries


def compile_po_to_lmo(po_path: Path) -> bytes:
    """Compile a gettext .po file to OpenWrt LuCI big-endian .lmo binary."""
    pairs = parse_po(po_path.read_text(encoding="utf-8"))
    out = bytearray()
    index = []
    seen_keys = set()

    for msgid, msgstr in pairs:
        kb = msgid.encode("utf-8")
        vb = msgstr.encode("utf-8")
        key_id = sfh_hash(kb)
        val_id = sfh_hash(vb)
        if key_id == val_id or key_id in seen_keys:
            continue
        seen_keys.add(key_id)
        offset = len(out)
        length = len(vb)
        out.extend(vb)
        pad = (4 - (length % 4)) % 4
        if pad:
            out.extend(b"\x00" * pad)
        index.append((key_id, val_id, offset, length))

    idx_offset = len(out)
    index.sort(key=lambda item: item[0])
    for key_id, val_id, offset, length in index:
        out.extend(struct.pack(">IIII", key_id, val_id, offset, length))
    out.extend(struct.pack(">I", idx_offset))
    return bytes(out)


def read_unix_bytes(path: Path) -> bytes:
    """Read text file and normalize CRLF -> LF for Linux/OpenWrt."""
    return path.read_bytes().replace(b"\r\n", b"\n")


def add_dir_hierarchy(tar: tarfile.TarFile, arc_path: str, added_dirs: set[str], mtime: int):
    parts = arc_path.strip("/").split("/")[:-1]
    cur = "."
    if cur not in added_dirs:
        ti = tarfile.TarInfo("./")
        ti.type = tarfile.DIRTYPE
        ti.mode = 0o755
        ti.uid = 0
        ti.gid = 0
        ti.uname = "root"
        ti.gname = "root"
        ti.mtime = mtime
        tar.addfile(ti)
        added_dirs.add(cur)

    for p in parts:
        if p == ".":
            continue
        cur = f"{cur}/{p}"
        if cur not in added_dirs:
            ti = tarfile.TarInfo(cur + "/")
            ti.type = tarfile.DIRTYPE
            ti.mode = 0o755
            ti.uid = 0
            ti.gid = 0
            ti.uname = "root"
            ti.gname = "root"
            ti.mtime = mtime
            tar.addfile(ti)
            added_dirs.add(cur)


def add_bytes(tar: tarfile.TarFile, arc_name: str, data: bytes, mode: int, mtime: int, added_dirs: set[str] | None = None):
    if added_dirs is not None:
        add_dir_hierarchy(tar, arc_name, added_dirs, mtime)
    ti = tarfile.TarInfo(arc_name)
    ti.size = len(data)
    ti.mode = mode
    ti.uid = 0
    ti.gid = 0
    ti.uname = "root"
    ti.gname = "root"
    ti.mtime = mtime
    tar.addfile(ti, io.BytesIO(data))


def build_ipk(out_dir: Path | None = None) -> Path:
    mtime = int(time.time())
    pkg_ver = f"{read_pkg_version()}-{PKG_RELEASE}"
    out_filename = f"{PKG_NAME}_{pkg_ver}_all.ipk"
    target_dir = out_dir if out_dir is not None else ROOT
    target_dir.mkdir(parents=True, exist_ok=True)

    # 1. Compile zh_Hans .po -> .lmo
    lmo_bytes = compile_po_to_lmo(ROOT / "po" / "zh_Hans" / "taskmanager.po")

    # 2. Build data.tar.gz
    data_files = [
        ("./www/luci-static/resources/view/taskmanager/index.js",
         read_unix_bytes(ROOT / "htdocs/luci-static/resources/view/taskmanager/index.js"), 0o644),
        ("./www/luci-static/resources/view/taskmanager/taskmanager.css",
         read_unix_bytes(ROOT / "htdocs/luci-static/resources/view/taskmanager/taskmanager.css"), 0o644),
        ("./usr/share/rpcd/ucode/taskmanager.uc",
         read_unix_bytes(ROOT / "root/usr/share/rpcd/ucode/taskmanager.uc"), 0o644),
        ("./usr/share/rpcd/acl.d/luci-app-taskmanager.json",
         read_unix_bytes(ROOT / "root/usr/share/rpcd/acl.d/luci-app-taskmanager.json"), 0o644),
        ("./usr/share/luci/menu.d/luci-app-taskmanager.json",
         read_unix_bytes(ROOT / "root/usr/share/luci/menu.d/luci-app-taskmanager.json"), 0o644),
        ("./usr/lib/lua/luci/i18n/taskmanager.zh-cn.lmo",
         lmo_bytes, 0o644),
    ]

    data_buf = io.BytesIO()
    added_dirs: set[str] = set()
    with tarfile.open(fileobj=data_buf, mode="w:gz", format=tarfile.GNU_FORMAT) as tar:
        for arc_name, payload, mode in data_files:
            add_bytes(tar, arc_name, payload, mode, mtime, added_dirs)
    data_tar_gz = data_buf.getvalue()

    # 3. Build control.tar.gz
    installed_size = len(data_tar_gz)
    control_txt = (
        f"Package: {PKG_NAME}\n"
        f"Version: {pkg_ver}\n"
        f"Depends: libc, luci-base, rpcd-mod-ucode\n"
        f"SourceName: {PKG_NAME}\n"
        f"License: Apache-2.0\n"
        f"Section: luci\n"
        f"Architecture: all\n"
        f"Installed-Size: {installed_size}\n"
        f"Description: Win11-style real-time Task Manager for OpenWrt 24.10 LuCI (CPU, Memory, Network & Processes)\n"
    ).encode("utf-8")

    postinst_txt = (
        "#!/bin/sh\n"
        "[ -n \"${IPKG_INSTROOT}\" ] || {\n"
        "\trm -rf /tmp/luci-indexcache* /tmp/luci-modulecache\n"
        "\t/etc/init.d/rpcd restart >/dev/null 2>&1 || true\n"
        "}\n"
        "exit 0\n"
    ).encode("utf-8")

    postrm_txt = (
        "#!/bin/sh\n"
        "[ -n \"${IPKG_INSTROOT}\" ] || {\n"
        "\trm -rf /tmp/luci-indexcache* /tmp/luci-modulecache\n"
        "\t/etc/init.d/rpcd restart >/dev/null 2>&1 || true\n"
        "}\n"
        "exit 0\n"
    ).encode("utf-8")

    control_buf = io.BytesIO()
    with tarfile.open(fileobj=control_buf, mode="w:gz", format=tarfile.GNU_FORMAT) as tar:
        add_bytes(tar, "./control", control_txt, 0o644, mtime)
        add_bytes(tar, "./postinst", postinst_txt, 0o755, mtime)
        add_bytes(tar, "./postrm", postrm_txt, 0o755, mtime)
    control_tar_gz = control_buf.getvalue()

    # 4. Build outer .ipk (OpenWrt opkg tar.gz container)
    out_path = target_dir / out_filename
    with tarfile.open(out_path, mode="w:gz", format=tarfile.GNU_FORMAT) as ipk:
        add_bytes(ipk, "./debian-binary", b"2.0\n", 0o644, mtime)
        add_bytes(ipk, "./data.tar.gz", data_tar_gz, 0o644, mtime)
        add_bytes(ipk, "./control.tar.gz", control_tar_gz, 0o644, mtime)

    return out_path


def main():
    parser = argparse.ArgumentParser(description="Build OpenWrt luci-app-taskmanager .ipk or .lmo")
    parser.add_argument("--out-dir", type=Path, default=None, help="Output directory for .ipk")
    parser.add_argument("--lmo-only", type=Path, default=None, help="Compile only zh-cn .lmo to given path")
    args = parser.parse_args()

    if args.lmo_only is not None:
        lmo_bytes = compile_po_to_lmo(ROOT / "po" / "zh_Hans" / "taskmanager.po")
        args.lmo_only.parent.mkdir(parents=True, exist_ok=True)
        args.lmo_only.write_bytes(lmo_bytes)
        print(f"Compiled LMO: {args.lmo_only} ({len(lmo_bytes)} bytes)")
        return

    ipk_file = build_ipk(args.out_dir)
    print(f"Successfully built: {ipk_file} ({ipk_file.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
