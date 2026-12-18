# luci-app-taskmanager — OpenWrt 24.10 / 25.x universal package Makefile
# Works both standalone inside SDK package/ and inside feeds without requiring feeds/luci.

include $(TOPDIR)/rules.mk

PKG_NAME:=luci-app-taskmanager
PKG_VERSION:=$(strip $(shell cat $(CURDIR)/VERSION 2>/dev/null || echo "1.0.0"))
PKG_RELEASE:=1

PKG_LICENSE:=Apache-2.0
PKG_MAINTAINER:=nuo12138 <41539650+nuo12138@users.noreply.github.com>

include $(INCLUDE_DIR)/package.mk

define Package/$(PKG_NAME)
  SECTION:=luci
  CATEGORY:=LuCI
  SUBMENU:=3. Applications
  TITLE:=Win11-style real-time Task Manager for LuCI
  DEPENDS:=+luci-base +rpcd-mod-ucode
  PKGARCH:=all
endef

define Package/$(PKG_NAME)/description
  Windows 11-style real-time Task Manager for OpenWrt 24.10 / 25.x LuCI.
  Displays real-time CPU (overall & per-core with kernel times), Memory composition,
  Network throughput graphs, and a live sortable Process manager powered by ucode rpcd.
endef

define Build/Prepare
	mkdir -p $(PKG_BUILD_DIR)
endef

define Build/Compile
	python3 $(CURDIR)/build_ipk.py --lmo-only $(PKG_BUILD_DIR)/taskmanager.zh-cn.lmo
endef

define Package/$(PKG_NAME)/install
	$(INSTALL_DIR) $(1)/www/luci-static/resources/view/taskmanager
	$(INSTALL_DATA) $(CURDIR)/htdocs/luci-static/resources/view/taskmanager/index.js $(1)/www/luci-static/resources/view/taskmanager/index.js
	$(INSTALL_DATA) $(CURDIR)/htdocs/luci-static/resources/view/taskmanager/taskmanager.css $(1)/www/luci-static/resources/view/taskmanager/taskmanager.css

	$(INSTALL_DIR) $(1)/usr/share/rpcd/ucode
	$(INSTALL_DATA) $(CURDIR)/root/usr/share/rpcd/ucode/taskmanager.uc $(1)/usr/share/rpcd/ucode/taskmanager.uc

	$(INSTALL_DIR) $(1)/usr/share/rpcd/acl.d
	$(INSTALL_DATA) $(CURDIR)/root/usr/share/rpcd/acl.d/luci-app-taskmanager.json $(1)/usr/share/rpcd/acl.d/luci-app-taskmanager.json

	$(INSTALL_DIR) $(1)/usr/share/luci/menu.d
	$(INSTALL_DATA) $(CURDIR)/root/usr/share/luci/menu.d/luci-app-taskmanager.json $(1)/usr/share/luci/menu.d/luci-app-taskmanager.json

	$(INSTALL_DIR) $(1)/usr/lib/lua/luci/i18n
	$(INSTALL_DATA) $(PKG_BUILD_DIR)/taskmanager.zh-cn.lmo $(1)/usr/lib/lua/luci/i18n/taskmanager.zh-cn.lmo
endef

define Package/$(PKG_NAME)/postinst
#!/bin/sh
[ -n "$${IPKG_INSTROOT}" ] || {
	rm -rf /tmp/luci-indexcache* /tmp/luci-modulecache
	/etc/init.d/rpcd restart >/dev/null 2>&1 || true
}
exit 0
endef

define Package/$(PKG_NAME)/postrm
#!/bin/sh
[ -n "$${IPKG_INSTROOT}" ] || {
	rm -rf /tmp/luci-indexcache* /tmp/luci-modulecache
	/etc/init.d/rpcd restart >/dev/null 2>&1 || true
}
exit 0
endef

$(eval $(call BuildPackage,$(PKG_NAME)))
