#!/usr/bin/env bash
# Two virtual MikroTik routers, joined by three "internet lines", for the office VPN tests.
#   test/chr/vpn-lab.sh <version> <folder>          (Linux, needs sudo and qemu)
#
#   PC (namespace "pc") -- ether5 [ office ] ether2/3/4 ==three lines== ether2/3/4 [ other ] -- internet
#
# "office" is the router XploBox manages (SSH on 127.0.0.1:2222, API on 8728). "other" plays the three
# providers and the other office at once (SSH on 127.0.0.1:2223). Only example addresses are used.
set -euo pipefail
version="$1"; dir="$2"; mkdir -p "$dir"
img="$dir/chr-$version.img"
if [ ! -s "$img" ]; then
  curl -fsSL --retry 3 -o "$img.zip" "https://download.mikrotik.com/routeros/$version/chr-$version.img.zip"
  unzip -o -q "$img.zip" -d "$dir"
fi
cp "$img" "$dir/office.img"; cp "$img" "$dir/other.img"
sudo sysctl -q net.ipv4.ping_group_range="0 2147483647"
sudo ip netns add pc 2>/dev/null || true
accel=tcg; [ -e /dev/kvm ] && accel=kvm
vm() { # name, ssh port, first two digits of the MAC, "listen" or "connect", extra arguments
  local name=$1 port=$2 m=$3 how=$4 api=""; shift 4
  [ "$name" = office ] && api=",hostfwd=tcp:127.0.0.1:8728-:8728"
  sudo qemu-system-x86_64 -machine accel=$accel -m 256 -smp 1 -display none -daemonize -pidfile "$dir/$name.pid" -serial "file:$dir/$name.log" \
    -drive "file=$dir/$name.img,format=raw,if=virtio" \
    -netdev "user,id=n1,net=10.0.2.0/24,hostfwd=tcp:127.0.0.1:$port-:22$api" -device "virtio-net-pci,netdev=n1,mac=52:54:00:00:$m:01" \
    $(for i in 1 2 3; do echo "-netdev socket,id=l$i,$how=127.0.0.1:700$i -device virtio-net-pci,netdev=l$i,mac=52:54:00:00:$m:0$((i + 1))"; done) "$@"
}
vm office 2222 0a listen -netdev tap,id=lan,ifname=xbtap0,script=no,downscript=no -device virtio-net-pci,netdev=lan,mac=52:54:00:00:0a:05
vm other 2223 0b connect
sudo ip link set xbtap0 netns pc
sudo ip netns exec pc ip link set lo up
sudo ip netns exec pc ip link set xbtap0 address 02:00:00:00:00:50 up
sudo ip netns exec pc ip addr replace 192.168.88.50/24 dev xbtap0
sudo ip netns exec pc ip route replace default via 192.168.88.1
echo "Two RouterOS $version are starting (accel=$accel)"
