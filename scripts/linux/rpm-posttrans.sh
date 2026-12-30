#!/bin/sh
# Removal scripts run after the new package's install script on upgrade.
binary=/opt/ConnBase/connbase
link=/usr/bin/connbase
if [ ! -x "$binary" ] || [ -e "$link" ] || [ -L "$link" ]; then
  exit 0
fi

if command -v update-alternatives >/dev/null 2>&1; then
  update-alternatives --install "$link" connbase "$binary" 100
else
  ln -s "$binary" "$link"
fi
