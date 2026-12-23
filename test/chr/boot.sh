#!/usr/bin/env bash
# Starts MikroTik's free virtual router (CHR) for the tests. Linux, needs sudo and qemu.
#   test/chr/boot.sh <version> <folder>
# Network cards of the virtual router:
#   ether1  internet line 1 (10.0.2.0/24)     SSH on 127.0.0.1:2222, API on 127.0.0.1:8728
#   ether2  internet line 2 (10.0.3.0/24)
#   ether3  the home network; a "PC" is attached to it in the network namespace "pc"
#   ether4  a free port: a cable with nothing at the other end
set -euo pipefail
version="$1"; dir="$2"; mkdir -p "$dir"
img="$dir/chr-$version.img"
if [ ! -s "$img" ]; then
  curl -fsSL --retry 3 -o "$img.zip" "https://download.mikrotik.com/routeros/$version/chr-$version.img.zip"
  unzip -o -q "$img.zip" -d "$dir"
fi
cp "$img" "$dir/run.img"
sudo sysctl -q net.ipv4.ping_group_range="0 2147483647"
sudo ip netns add pc 2>/dev/null || true
accel=tcg; [ -e /dev/kvm ] && accel=kvm
sudo qemu-system-x86_64 -machine accel=$accel -m 256 -smp 1 -display none -daemonize -pidfile "$dir/qemu.pid" -serial "file:$dir/serial.log" \
  -drive "file=$dir/run.img,format=raw,if=virtio" \
  -netdev user,id=n1,net=10.0.2.0/24,hostfwd=tcp:127.0.0.1:2222-:22,hostfwd=tcp:127.0.0.1:8728-:8728 -device virtio-net-pci,netdev=n1,mac=52:54:00:00:00:01 \
  -netdev user,id=n2,net=10.0.3.0/24 -device virtio-net-pci,netdev=n2,mac=52:54:00:00:00:02 \
  -netdev tap,id=n3,ifname=xbtap0,script=no,downscript=no -device virtio-net-pci,netdev=n3,mac=52:54:00:00:00:03 \
  -netdev tap,id=n4,ifname=xbtap4,script=no,downscript=no -device virtio-net-pci,netdev=n4,mac=52:54:00:00:00:04
sudo ip link set xbtap4 up
sudo ip link set xbtap0 netns pc
sudo ip netns exec pc ip link set lo up
sudo ip netns exec pc ip link set xbtap0 address 02:00:00:00:00:50 up
echo "RouterOS $version is starting (accel=$accel)"
