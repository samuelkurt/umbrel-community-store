#!/bin/sh
# Runs dnsmasq (DHCP only) while /dhcp/dnsmasq.conf exists, and restarts it when the file changes. Started with
# "/bin/sh /hooks/dhcp.sh", so it needs no executable bit.
CONF=/dhcp/dnsmasq.conf
PID=
stop() { [ -n "$PID" ] && kill "$PID" 2>/dev/null && wait "$PID" 2>/dev/null; PID=; }
trap 'stop; exit 0' TERM INT
SEEN=
while :; do
  NOW=
  [ -f "$CONF" ] && NOW=$(cksum "$CONF")
  if [ "$NOW" != "$SEEN" ]; then
    stop
    SEEN=$NOW
    if [ -n "$NOW" ]; then
      if dnsmasq --test --conf-file="$CONF"; then
        dnsmasq --keep-in-foreground --log-facility=- --conf-file="$CONF" &
        PID=$!
        echo "DHCP is on"
      fi
    else
      echo "DHCP is off"
    fi
  elif [ -n "$PID" ] && ! kill -0 "$PID" 2>/dev/null; then
    echo "dnsmasq stopped, starting it again"
    PID=
    SEEN=
  fi
  sleep 3 &
  wait $!
done
