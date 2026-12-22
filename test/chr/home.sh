#!/bin/sh
# Called by udhcpc: gives the test PC the address the MikroTik offers.
case "$1" in
  bound|renew) ip addr flush dev "$interface"; ip addr add "$ip/$mask" dev "$interface"; [ -n "$router" ] && ip route replace default via "${router%% *}";
    mkdir -p /etc/netns/pc; echo "nameserver ${dns%% *}" > /etc/netns/pc/resolv.conf;;
esac
