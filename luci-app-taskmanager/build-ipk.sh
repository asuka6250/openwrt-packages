#!/usr/bin/env sh
# Build a standalone architecture-independent (.ipk) for OpenWrt 24.10
# without requiring the full OpenWrt SDK (pure JS + ucode + JSON).
set -eu

PKG_NAME="luci-app-taskmanager"
PKG_VER="1.0.0-1"
OUT_IPK="${PKG_NAME}_${PKG_VER}_all.ipk"
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

mkdir -p \
	"$TMP_DIR/data/www/luci-static/resources/view/taskmanager" \
	"$TMP_DIR/data/usr/share/rpcd/ucode" \
	"$TMP_DIR/data/usr/share/rpcd/acl.d" \
	"$TMP_DIR/data/usr/share/luci/menu.d" \
	"$TMP_DIR/control"

cp "$SCRIPT_DIR/htdocs/luci-static/resources/view/taskmanager/index.js" \
	"$TMP_DIR/data/www/luci-static/resources/view/taskmanager/"
cp "$SCRIPT_DIR/htdocs/luci-static/resources/view/taskmanager/taskmanager.css" \
	"$TMP_DIR/data/www/luci-static/resources/view/taskmanager/"
cp "$SCRIPT_DIR/root/usr/share/rpcd/ucode/taskmanager.uc" \
	"$TMP_DIR/data/usr/share/rpcd/ucode/"
cp "$SCRIPT_DIR/root/usr/share/rpcd/acl.d/luci-app-taskmanager.json" \
	"$TMP_DIR/data/usr/share/rpcd/acl.d/"
cp "$SCRIPT_DIR/root/usr/share/luci/menu.d/luci-app-taskmanager.json" \
	"$TMP_DIR/data/usr/share/luci/menu.d/"

# Optional: compile zh_Hans .lmo if po2lmo is available
if command -v po2lmo >/dev/null 2>&1; then
	mkdir -p "$TMP_DIR/data/usr/lib/lua/luci/i18n"
	po2lmo "$SCRIPT_DIR/po/zh_Hans/taskmanager.po" \
		"$TMP_DIR/data/usr/lib/lua/luci/i18n/taskmanager.zh-cn.lmo"
fi

cat > "$TMP_DIR/control/control" <<EOF
Package: ${PKG_NAME}
Version: ${PKG_VER}
Depends: libc, luci-base, rpcd-mod-ucode
Section: luci
Architecture: all
Installed-Size: 32
Description: Win11-style real-time Task Manager for OpenWrt 24.10 LuCI (CPU, Memory, Network & Processes)
EOF

cat > "$TMP_DIR/control/postinst" <<'EOF'
#!/bin/sh
[ -n "${IPKG_INSTROOT}" ] || {
	rm -rf /tmp/luci-indexcache* /tmp/luci-modulecache
	/etc/init.d/rpcd restart >/dev/null 2>&1 || true
}
exit 0
EOF

cat > "$TMP_DIR/control/postrm" <<'EOF'
#!/bin/sh
[ -n "${IPKG_INSTROOT}" ] || {
	rm -rf /tmp/luci-indexcache* /tmp/luci-modulecache
	/etc/init.d/rpcd restart >/dev/null 2>&1 || true
}
exit 0
EOF

chmod 0755 "$TMP_DIR/control/postinst" "$TMP_DIR/control/postrm"
printf '2.0\n' > "$TMP_DIR/debian-binary"

(cd "$TMP_DIR/data" && tar --owner=0 --group=0 -czf "$TMP_DIR/data.tar.gz" .)
(cd "$TMP_DIR/control" && tar --owner=0 --group=0 -czf "$TMP_DIR/control.tar.gz" .)
(cd "$TMP_DIR" && tar --owner=0 --group=0 -czf "$SCRIPT_DIR/$OUT_IPK" ./debian-binary ./data.tar.gz ./control.tar.gz)

echo "Built: $SCRIPT_DIR/$OUT_IPK"
