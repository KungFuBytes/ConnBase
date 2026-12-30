#!/bin/sh
# RPM passes the number of remaining installations after removal.
if [ "$1" != 0 ]; then
  exit 0
fi

if command -v update-alternatives >/dev/null 2>&1; then
  update-alternatives --remove connbase /opt/ConnBase/connbase
fi
if [ "$(readlink /usr/bin/connbase)" = /opt/ConnBase/connbase ]; then
  rm -f /usr/bin/connbase
fi

profile=/etc/apparmor.d/connbase
if [ -f "$profile" ]; then
  if apparmor_status --enabled >/dev/null 2>&1 && ! ischroot 2>/dev/null && command -v apparmor_parser >/dev/null 2>&1; then
    apparmor_parser --remove "$profile" || true
  fi
  rm -f "$profile"
fi
