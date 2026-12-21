/*
 * Curated RouterOS command tree and guide for the XploBox terminal (items 22a, 22b).
 *
 * It isn't the full RouterOS command set: it holds the menus people use, with a one-line
 * description each. The safety check (ros-safety.js) treats anything that isn't in here as
 * "might change the router", so a gap here can only make the terminal stricter.
 *
 * Bump TREE_VERSION when the content changes.
 */
'use strict';

const TREE_VERSION = '2026.12';

// Commands most list menus have.
const LIST_CMDS = {
  print: 'Show the items', add: 'Add an item', set: 'Change an item', remove: 'Delete an item',
  enable: 'Turn an item on', disable: 'Turn an item off without deleting it', comment: 'Set the comment of an item',
  move: 'Change the order', find: 'Find item ids (used inside [ ])', get: 'Read one value (used inside [ ])',
  export: 'Show the configuration as commands', edit: 'Text editor (not available here)', unset: 'Clear a property',
};
const SETTINGS_CMDS = {
  print: 'Show the settings', set: 'Change the settings', get: 'Read one value (used inside [ ])',
  export: 'Show the configuration as commands', edit: 'Text editor (not available here)', unset: 'Clear a property',
};
const READONLY_CMDS = { print: 'Show the items', find: LIST_CMDS.find, get: LIST_CMDS.get };

// d: description, p: common parameters, k: 'settings' | 'readonly' | 'none' (default: list),
// c: extra commands, ros: 6 or 7 when only that version has the menu, note: version difference.
const MENUS = {
  '': { k: 'none', d: 'Top level', c: {
    ping: 'Check whether an address answers', export: 'Show the whole configuration as commands',
    import: 'Run a script file from the router', password: 'Change your password (interactive)', quit: 'Log out of the console',
    undo: 'Undo the last change', redo: 'Redo the last undone change', setup: 'First-time setup (interactive)', beep: 'Beep',
  } },

  'system': { k: 'none', d: 'Device settings, updates, scripts, backups', c: {
    reboot: 'Restart the router', shutdown: 'Turn the router off', 'reset-configuration': 'Erase the whole configuration',
    ssh: 'SSH to another device (interactive)', telnet: 'Telnet to another device (interactive)',
    'ssh-exec': 'Run a command on another device over SSH', 'serial-terminal': 'Serial console (interactive)', 'check-installation': 'Check the RouterOS files',
  } },
  'system resource': { k: 'settings', d: 'Uptime, CPU, memory, RouterOS version', c: { monitor: 'Live CPU and memory' } },
  'system resource cpu': { k: 'readonly', d: 'Load of each CPU core' },
  'system resource irq': { d: 'Interrupts' }, 'system resource pci': { k: 'readonly', d: 'PCI devices' }, 'system resource usb': { d: 'USB devices' },
  'system health': { k: 'settings', d: 'Temperature, voltage, fans' },
  'system identity': { k: 'settings', d: 'Router name', p: 'name' },
  'system clock': { k: 'settings', d: 'Date, time and time zone', p: 'date time time-zone-name time-zone-autodetect' },
  'system ntp client': { k: 'settings', d: 'Set the clock from the internet', p: 'enabled mode servers', note: 'RouterOS 6 uses primary-ntp / secondary-ntp; RouterOS 7 uses servers' },
  'system ntp server': { k: 'settings', d: 'Give the time to other devices', p: 'enabled broadcast' },
  'system routerboard': { k: 'settings', d: 'Model, serial number, firmware', c: { upgrade: 'Install the bundled firmware (active after a restart)' } },
  'system routerboard settings': { k: 'settings', d: 'Boot settings', p: 'auto-upgrade boot-device protected-routerboot' },
  'system package': { d: 'Installed packages', c: { downgrade: 'Install older packages and restart', uninstall: 'Remove a package at the next restart', 'apply-changes': 'Apply package changes and restart' } },
  'system package update': { k: 'settings', d: 'RouterOS updates', p: 'channel', c: { 'check-for-updates': 'Ask MikroTik for the newest version', download: 'Download the update', install: 'Install the update and restart', cancel: 'Stop the check or download' } },
  'system backup': { k: 'none', d: 'Binary backups', p: 'name password encryption dont-encrypt', c: { save: 'Write a backup file', load: 'Restore a backup file and restart' } },
  'system backup cloud': { d: 'Backups in MikroTik cloud', c: { 'upload-file': 'Upload a backup', 'download-file': 'Download a backup', 'remove-file': 'Delete the cloud backup' } },
  'system script': { d: 'Stored scripts', p: 'name source policy comment', c: { run: 'Run a stored script' } },
  'system script job': { d: 'Scripts that are running' }, 'system script environment': { d: 'Global script variables' },
  'system scheduler': { d: 'Run scripts at set times', p: 'name on-event start-date start-time interval policy disabled comment' },
  'system logging': { d: 'What is written to the log', p: 'topics action prefix disabled' }, 'system logging action': { d: 'Where the log goes', p: 'name target remote' },
  'system history': { k: 'readonly', d: 'Recent configuration changes' }, 'system license': { k: 'settings', d: 'License level' },
  'system note': { k: 'settings', d: 'Message shown at login', p: 'note show-at-login' }, 'system leds': { d: 'LED behaviour' },
  'system watchdog': { k: 'settings', d: 'Restart the router when it hangs', p: 'watch-address watchdog-timer' }, 'system ups': { d: 'UPS monitoring' },
  'system console': { d: 'Console settings' }, 'system device-mode': { k: 'settings', d: 'Restrictions on what RouterOS may do', c: { update: 'Change the device mode (needs a button press or power cycle)' }, note: 'Recent versions only' },

  'log': { k: 'readonly', d: 'Router log', p: 'topics message', c: { info: 'Write an info line', warning: 'Write a warning line', error: 'Write an error line', debug: 'Write a debug line' } },
  'file': { d: 'Files on the router', p: 'name contents' },
  'disk': { d: 'Disks and storage', c: { 'format-drive': 'Erase and format a drive', format: 'Erase and format a drive', 'eject-drive': 'Eject a drive', eject: 'Eject a drive' } },
  'port': { d: 'Serial ports' }, 'certificate': { d: 'Certificates', p: 'name common-name days-valid key-usage', c: { sign: 'Sign a certificate', import: 'Import a certificate file', 'export-certificate': 'Write a certificate to a file', 'create-certificate-request': 'Create a signing request', 'enable-ssl-certificate': "Get a Let's Encrypt certificate" } },
  'radius': { d: 'RADIUS servers', p: 'service address secret' }, 'snmp': { k: 'settings', d: 'SNMP monitoring', p: 'enabled contact location trap-community' }, 'snmp community': { d: 'SNMP communities', p: 'name addresses read-access write-access' },

  'user': { d: 'Router logins', p: 'name group password address disabled comment' },
  'user group': { d: 'What each login may do', p: 'name policy' }, 'user active': { k: 'readonly', d: 'Who is logged in', c: { 'request-logout': 'Log a session out' } },
  'user ssh-keys': { d: 'SSH keys of the logins', p: 'user', c: { import: 'Add a key from a file' } }, 'user aaa': { k: 'settings', d: 'Log in through RADIUS', p: 'use-radius' }, 'user settings': { k: 'settings', d: 'Password rules', p: 'minimum-password-length' },

  'interface': { d: 'All network interfaces', p: 'name mtu disabled comment', c: { 'monitor-traffic': 'Live traffic on an interface', 'reset-counters': 'Reset the traffic counters', 'reset-counters-all': 'Reset all traffic counters' } },
  'interface ethernet': { d: 'Ethernet ports', p: 'name mtu mac-address speed auto-negotiation poe-out disabled comment', c: { monitor: 'Live link state', 'reset-mac-address': 'Go back to the factory MAC address', 'reset-counters': 'Reset the traffic counters', 'cable-test': 'Test the cable', blink: 'Blink the port LED' } },
  'interface ethernet poe': { d: 'Power over Ethernet', p: 'poe-out poe-priority', c: { monitor: 'Live PoE state', 'power-cycle': 'Turn PoE off and on' } }, 'interface ethernet switch': { d: 'Switch chip' }, 'interface ethernet switch port': { d: 'Switch chip ports' },
  'interface bridge': { d: 'Bridges (LAN)', p: 'name vlan-filtering protocol-mode disabled comment', c: { monitor: 'Live bridge state' } },
  'interface bridge port': { d: 'Ports that belong to a bridge', p: 'bridge interface pvid frame-types hw disabled comment', c: { monitor: 'Live port state' } },
  'interface bridge vlan': { d: 'VLANs on a bridge', p: 'bridge vlan-ids tagged untagged' }, 'interface bridge host': { d: 'MAC addresses the bridge learned' }, 'interface bridge settings': { k: 'settings', d: 'Bridge options', p: 'use-ip-firewall' },
  'interface vlan': { d: 'VLAN interfaces', p: 'name vlan-id interface mtu disabled comment' }, 'interface bonding': { d: 'Several ports as one link', p: 'name slaves mode' }, 'interface vrrp': { d: 'Backup gateway', p: 'name interface vrid priority' },
  'interface list': { d: 'Named groups of interfaces (WAN, LAN)', p: 'name include exclude comment' }, 'interface list member': { d: 'Interfaces in each group', p: 'list interface disabled comment' },
  'interface lte': { d: 'Mobile internet', p: 'name apn-profiles', c: { monitor: 'Live signal', info: 'Modem information' } }, 'interface lte apn': { d: 'Mobile internet access points', p: 'name apn authentication user password' },
  'interface pppoe-client': { d: 'Internet with a user name (PPPoE)', p: 'name interface user password add-default-route use-peer-dns disabled comment', c: { monitor: 'Live state' } },
  'interface l2tp-client': { d: 'L2TP VPN connections', p: 'name connect-to user password use-ipsec ipsec-secret disabled', c: { monitor: 'Live state' } }, 'interface pptp-client': { d: 'PPTP VPN connections (insecure)', p: 'name connect-to user password', c: { monitor: 'Live state' } },
  'interface sstp-client': { d: 'SSTP VPN connections', p: 'name connect-to user password', c: { monitor: 'Live state' } }, 'interface ovpn-client': { d: 'OpenVPN connections', p: 'name connect-to port user password certificate', c: { monitor: 'Live state' } },
  'interface l2tp-server server': { k: 'settings', d: 'L2TP VPN server', p: 'enabled use-ipsec ipsec-secret default-profile authentication' }, 'interface pptp-server server': { k: 'settings', d: 'PPTP VPN server (insecure)', p: 'enabled default-profile' },
  'interface sstp-server server': { k: 'settings', d: 'SSTP VPN server', p: 'enabled certificate default-profile' }, 'interface ovpn-server server': { d: 'OpenVPN server', p: 'enabled certificate port default-profile', note: 'Settings in RouterOS 6 and early 7, a list in newer 7' },
  'interface wireguard': { ros: 7, d: 'WireGuard VPN', p: 'name listen-port private-key mtu disabled comment' }, 'interface wireguard peers': { ros: 7, d: 'WireGuard devices', p: 'interface public-key preshared-key allowed-address endpoint-address endpoint-port persistent-keepalive disabled comment' },
  'interface gre': { d: 'GRE tunnels', p: 'name remote-address local-address' }, 'interface eoip': { d: 'EoIP tunnels', p: 'name remote-address tunnel-id' }, 'interface ipip': { d: 'IP-in-IP tunnels', p: 'name remote-address' }, 'interface veth': { ros: 7, d: 'Virtual ports for containers', p: 'name address gateway' },
  'interface wireless': { d: 'Wi-Fi (older driver)', p: 'name ssid band frequency channel-width country mode security-profile disabled', c: { monitor: 'Live state', scan: 'Look for networks (disconnects clients)' }, note: 'Newer Wi-Fi models on RouterOS 7.13+ use /interface wifi' },
  'interface wireless registration-table': { d: 'Connected Wi-Fi devices (older driver)' }, 'interface wireless security-profiles': { d: 'Wi-Fi passwords (older driver)', p: 'name mode authentication-types wpa2-pre-shared-key' }, 'interface wireless access-list': { d: 'Which devices may join Wi-Fi', p: 'mac-address interface authentication' },
  'interface wifi': { ros: 7, d: 'Wi-Fi (newer driver)', p: 'name configuration security channel disabled comment', c: { monitor: 'Live state', scan: 'Look for networks (disconnects clients)' }, note: 'RouterOS 7.13 and later' },
  'interface wifi registration-table': { ros: 7, d: 'Connected Wi-Fi devices' }, 'interface wifi security': { ros: 7, d: 'Wi-Fi passwords', p: 'name authentication-types passphrase' }, 'interface wifi configuration': { ros: 7, d: 'Wi-Fi settings', p: 'name ssid country mode security' },

  'ip address': { d: 'IP addresses of the router', p: 'address interface network disabled comment' },
  'ip arp': { d: 'Which MAC address has which IP address', p: 'address mac-address interface' },
  'ip route': { d: 'Routes, including the default route to the internet', p: 'dst-address gateway distance routing-table check-gateway disabled comment', c: { check: 'Show which route an address uses' }, note: 'routing-mark in RouterOS 6, routing-table in RouterOS 7' },
  'ip route rule': { ros: 6, d: 'Rules that pick a routing table', note: '/routing rule in RouterOS 7' }, 'ip pool': { d: 'Address ranges for DHCP and VPN', p: 'name ranges next-pool comment' }, 'ip pool used': { k: 'readonly', d: 'Addresses in use' },
  'ip dns': { k: 'settings', d: 'DNS servers', p: 'servers allow-remote-requests cache-size use-doh-server verify-doh-cert' }, 'ip dns static': { d: 'Fixed DNS names and blocked sites', p: 'name address type regexp ttl match-subdomain disabled comment' }, 'ip dns cache': { k: 'readonly', d: 'Names looked up recently', c: { flush: 'Empty the DNS cache' } },
  'ip dhcp-client': { d: 'Get an address from the internet provider', p: 'interface add-default-route use-peer-dns disabled comment', c: { renew: 'Ask for the address again', release: 'Give the address back' } },
  'ip dhcp-server': { d: 'Give addresses to devices', p: 'name interface address-pool lease-time disabled comment', c: { setup: 'Setup questions (interactive)' } }, 'ip dhcp-server lease': { d: 'Devices and their addresses', p: 'address mac-address server comment disabled', c: { 'make-static': 'Always give this device the same address', 'check-status': 'Check whether the device answers' } },
  'ip dhcp-server network': { d: 'Gateway and DNS given to devices', p: 'address gateway dns-server domain comment' }, 'ip dhcp-server option': { d: 'Extra DHCP options', p: 'name code value' }, 'ip dhcp-relay': { d: 'Forward DHCP to another server' },
  'ip firewall': { k: 'none', d: 'Firewall' },
  'ip firewall filter': { d: 'Allow and block traffic', p: 'chain action protocol src-address dst-address src-address-list dst-address-list in-interface out-interface in-interface-list out-interface-list dst-port src-port connection-state place-before log disabled comment', c: { 'reset-counters': 'Reset the rule counters', 'reset-counters-all': 'Reset all rule counters' } },
  'ip firewall nat': { d: 'Port forwarding and internet sharing', p: 'chain action protocol dst-address dst-port to-addresses to-ports in-interface out-interface in-interface-list out-interface-list disabled comment', c: { 'reset-counters': 'Reset the rule counters', 'reset-counters-all': 'Reset all rule counters' } },
  'ip firewall mangle': { d: 'Mark traffic', p: 'chain action protocol src-address new-routing-mark new-connection-mark new-packet-mark passthrough disabled comment', c: { 'reset-counters': 'Reset the rule counters', 'reset-counters-all': 'Reset all rule counters' } },
  'ip firewall raw': { d: 'Early filtering', p: 'chain action protocol src-address dst-address in-interface disabled comment', c: { 'reset-counters': 'Reset the rule counters', 'reset-counters-all': 'Reset all rule counters' } }, 'ip firewall address-list': { d: 'Named lists of addresses', p: 'list address timeout disabled comment' },
  'ip firewall connection': { k: 'readonly', d: 'Open connections', c: { remove: 'Close a connection' } }, 'ip firewall connection tracking': { k: 'settings', d: 'Connection tracking', p: 'enabled tcp-established-timeout' }, 'ip firewall layer7-protocol': { d: 'Text patterns for the firewall', p: 'name regexp comment' }, 'ip firewall service-port': { d: 'Protocol helpers (FTP, SIP…)', p: 'disabled ports' },
  'ip service': { d: 'How the router can be managed (SSH, Winbox, web)', p: 'port address certificate disabled' }, 'ip ssh': { k: 'settings', d: 'SSH server settings', p: 'strong-crypto forwarding-enabled', c: { 'regenerate-host-key': 'Create new SSH keys', 'import-host-key': 'Import SSH keys', 'export-host-key': 'Write the SSH keys to a file' } }, 'ip neighbor': { k: 'readonly', d: 'MikroTik and other devices nearby' }, 'ip neighbor discovery-settings': { k: 'settings', d: 'Where the router announces itself', p: 'discover-interface-list' },
  'ip settings': { k: 'settings', d: 'IP options', p: 'ip-forward tcp-syncookies rp-filter' }, 'ip cloud': { k: 'settings', d: 'MikroTik dynamic DNS name', p: 'ddns-enabled update-time', c: { 'force-update': 'Update the name now' } }, 'ip upnp': { k: 'settings', d: 'Automatic port forwarding (UPnP)', p: 'enabled' }, 'ip upnp interfaces': { d: 'UPnP interfaces', p: 'interface type' },
  'ip hotspot': { d: 'Hotspot login page', p: 'name interface address-pool profile', c: { setup: 'Setup questions (interactive)' } }, 'ip hotspot user': { d: 'Hotspot logins', p: 'name password profile limit-uptime comment' }, 'ip hotspot user profile': { d: 'Hotspot limits', p: 'name rate-limit shared-users' }, 'ip hotspot active': { d: 'Devices logged in to the hotspot' }, 'ip hotspot host': { d: 'Devices seen by the hotspot' }, 'ip hotspot profile': { d: 'Hotspot server settings', p: 'name hotspot-address login-by' },
  'ip ipsec peer': { d: 'IPsec peers', p: 'name address profile exchange-mode' }, 'ip ipsec identity': { d: 'IPsec logins', p: 'peer auth-method secret' }, 'ip ipsec policy': { d: 'What IPsec encrypts', p: 'src-address dst-address peer' }, 'ip ipsec proposal': { d: 'IPsec encryption', p: 'name auth-algorithms enc-algorithms' }, 'ip ipsec profile': { d: 'IPsec key exchange', p: 'name hash-algorithm enc-algorithm dh-group' }, 'ip ipsec active-peers': { k: 'readonly', d: 'Connected IPsec peers', c: { 'kill-connections': 'Disconnect all peers' } }, 'ip ipsec installed-sa': { k: 'readonly', d: 'Active IPsec keys', c: { flush: 'Drop the active keys' } },
  'ip kid-control': { d: 'Internet times for children', p: 'name mon tue wed thu fri sat sun', c: { pause: 'Pause the internet', resume: 'Allow the internet again' } }, 'ip kid-control device': { d: 'Devices of each child', p: 'name user mac-address', c: { 'reset-counters': 'Reset the counters' } }, 'ip proxy': { k: 'settings', d: 'Web proxy', p: 'enabled port' }, 'ip socks': { k: 'settings', d: 'SOCKS proxy', p: 'enabled port' }, 'ip accounting': { ros: 6, k: 'settings', d: 'Traffic counting', p: 'enabled' }, 'ip traffic-flow': { k: 'settings', d: 'Send traffic statistics (NetFlow)', p: 'enabled interfaces' },
  'ipv6 address': { d: 'IPv6 addresses of the router', p: 'address interface from-pool advertise' }, 'ipv6 route': { d: 'IPv6 routes', p: 'dst-address gateway distance' }, 'ipv6 dhcp-client': { d: 'IPv6 from the internet provider', p: 'interface request pool-name', c: { renew: 'Ask again', release: 'Give the address back' } }, 'ipv6 firewall filter': { d: 'IPv6 firewall', p: 'chain action protocol src-address dst-address in-interface disabled comment' }, 'ipv6 firewall address-list': { d: 'IPv6 address lists', p: 'list address' }, 'ipv6 neighbor': { k: 'readonly', d: 'IPv6 devices nearby' }, 'ipv6 nd': { d: 'IPv6 announcements', p: 'interface' }, 'ipv6 settings': { k: 'settings', d: 'IPv6 options', p: 'disable-ipv6 forward' },

  'ppp profile': { d: 'VPN and PPPoE profiles', p: 'name local-address remote-address dns-server rate-limit' }, 'ppp secret': { d: 'VPN and PPPoE logins', p: 'name password service profile local-address remote-address disabled comment' }, 'ppp active': { k: 'readonly', d: 'Connected VPN users', c: { remove: 'Disconnect a user' } }, 'ppp aaa': { k: 'settings', d: 'VPN logins through RADIUS', p: 'use-radius accounting' },
  'queue simple': { d: 'Speed limits', p: 'name target max-limit burst-limit burst-threshold burst-time priority queue disabled comment', c: { 'reset-counters': 'Reset the counters', 'reset-counters-all': 'Reset all counters' } }, 'queue tree': { d: 'Speed limits with packet marks', p: 'name parent packet-mark max-limit priority queue disabled comment', c: { 'reset-counters': 'Reset the counters' } }, 'queue type': { d: 'How a queue shares the speed', p: 'name kind' }, 'queue interface': { d: 'Queue of each interface', p: 'queue' },
  'routing table': { ros: 7, d: 'Routing tables', p: 'name fib disabled comment' }, 'routing rule': { ros: 7, d: 'Rules that pick a routing table', p: 'src-address dst-address action table' }, 'routing ospf instance': { d: 'OSPF instances', p: 'name router-id' }, 'routing ospf area': { d: 'OSPF areas', p: 'name instance area-id' }, 'routing ospf neighbor': { k: 'readonly', d: 'OSPF neighbours' }, 'routing ospf interface-template': { ros: 7, d: 'OSPF interfaces', note: '/routing ospf interface in RouterOS 6' },
  'routing bgp peer': { ros: 6, d: 'BGP neighbours', note: '/routing bgp connection in RouterOS 7' }, 'routing bgp connection': { ros: 7, d: 'BGP neighbours', p: 'name remote.address remote.as local.role as' }, 'routing bgp session': { ros: 7, k: 'readonly', d: 'BGP state' }, 'routing filter rule': { ros: 7, d: 'Route filters', p: 'chain rule' }, 'routing route': { ros: 7, k: 'readonly', d: 'Every route' },

  'tool': { k: 'none', d: 'Diagnostics', c: {
    ping: 'Check whether an address answers', traceroute: 'Show the path to an address', torch: 'Live traffic by address', profile: 'What the CPU is busy with', 'ip-scan': 'Find devices on a network', 'mac-scan': 'Find MAC addresses',
    'bandwidth-test': 'Speed test to another MikroTik (heavy traffic)', 'speed-test': 'Speed test to another MikroTik (heavy traffic)', 'flood-ping': 'Many pings at once (heavy traffic)', fetch: 'Download or send a file', wol: 'Wake a computer (Wake-on-LAN)', 'mac-telnet': 'Console of a nearby MikroTik (interactive)', 'ping-speed': 'Rough speed estimate',
  } },
  'tool netwatch': { d: 'Watch whether a host answers', p: 'host interval timeout up-script down-script disabled comment' }, 'tool sniffer': { k: 'settings', d: 'Record network packets', p: 'interface filter-interface filter-ip-address file-name', c: { quick: 'Show packets live', start: 'Start recording', stop: 'Stop recording', save: 'Write the recording to a file' } }, 'tool sniffer packet': { k: 'readonly', d: 'Recorded packets' }, 'tool e-mail': { k: 'settings', d: 'E-mail settings', p: 'address server port from user password', c: { send: 'Send an e-mail' } }, 'tool graphing interface': { d: 'Traffic graphs', p: 'interface allow-address' }, 'tool bandwidth-server': { k: 'settings', d: 'Answer speed tests', p: 'enabled authenticate' }, 'tool mac-server': { k: 'settings', d: 'Console by MAC address', p: 'allowed-interface-list' }, 'tool mac-server mac-winbox': { k: 'settings', d: 'Winbox by MAC address', p: 'allowed-interface-list' }, 'tool romon': { k: 'settings', d: 'RoMON management network', p: 'enabled secrets', c: { ssh: 'Console over RoMON (interactive)' } }, 'tool sms': { k: 'settings', d: 'Text messages', p: 'port secret', c: { send: 'Send a text message' } },
  'container': { ros: 7, d: 'Containers', p: 'remote-image interface root-dir envlist', c: { start: 'Start a container', stop: 'Stop a container', shell: 'Shell inside a container (interactive)' }, note: 'Needs the container package' }, 'caps-man interface': { d: 'CAPsMAN Wi-Fi interfaces (older)' }, 'caps-man registration-table': { d: 'CAPsMAN connected devices (older)' }, 'caps-man manager': { k: 'settings', d: 'CAPsMAN (older)', p: 'enabled' },
};

// Values and meanings for parameters that need more than their name.
const PARAMS = {
  name: 'Name', comment: 'Note', disabled: 'yes or no', address: 'Address, for example 192.168.88.1/24', interface: 'Interface name', list: 'List name', chain: 'input = to the router, forward = through it', action: 'accept, drop, reject…',
  protocol: 'tcp, udp, icmp…', 'dst-port': 'Destination port(s), for example 80,443', 'src-address': 'From this address', 'dst-address': 'To this address', 'in-interface': 'Arrives on this interface', 'out-interface': 'Leaves through this interface',
  'in-interface-list': 'Arrives on a group (WAN, LAN)', 'out-interface-list': 'Leaves through a group (WAN, LAN)', 'src-address-list': 'From an address in this list', 'dst-address-list': 'To an address in this list', gateway: 'Next router', distance: 'Priority, lower is preferred',
  'to-addresses': 'Send to this address', 'to-ports': 'Send to this port', password: 'Password (never stored in the history)', group: 'full, write or read', 'max-limit': 'Upload/download limit, for example 10M/50M', target: 'Device or network to limit', bridge: 'Bridge name', 'vlan-id': '1 to 4094', servers: 'DNS or time servers, separated by commas',
  'place-before': 'Put the rule before this one', 'connection-state': 'new, established, related, invalid', interval: 'How often, for example 1d', 'on-event': 'Script to run', timeout: 'Remove automatically after this time', where: 'Only items that match', detail: 'Show every property', follow: 'Keep showing new lines', stats: 'Show counters', count: 'How many times', 'count-only': 'Show only the number of items', 'without-paging': 'Do not stop at each page', once: 'Show one reading and finish', terse: 'One item per line', size: 'Packet size', file: 'Write the result to a file on the router',
};

const FLAG_PARAMS = {
  print: ['detail', 'where', 'follow', 'stats', 'count-only', 'terse', 'without-paging', 'file='], export: ['file=', 'terse', 'verbose', 'compact'],
  ping: ['address=', 'count=', 'interval=', 'size=', 'interface=', 'src-address='], traceroute: ['address=', 'count=', 'src-address='], torch: ['interface=', 'src-address=', 'dst-address=', 'port='],
  'monitor-traffic': ['interface=', 'once'], monitor: ['once'],
};

// Which live names from the router complete which parameter.
const INTERFACE_PARAMS = new Set(['interface', 'in-interface', 'out-interface', 'bridge', 'interfaces', 'filter-interface', 'tagged', 'untagged', 'slaves']);
const ADDRESS_LIST_PARAMS = new Set(['src-address-list', 'dst-address-list']);
const INTERFACE_LIST_PARAMS = new Set(['in-interface-list', 'out-interface-list', 'discover-interface-list', 'allowed-interface-list']);

// ---------- Lookup ----------

// Every menu path, including parents that have no entry of their own ("ip", "queue"…).
const SUBMENUS = new Map([['', new Set()]]);
for (const p of Object.keys(MENUS)) {
  const parts = p ? p.split(' ') : [];
  for (let i = 0; i < parts.length; i++) {
    const parent = parts.slice(0, i).join(' ');
    const here = parts.slice(0, i + 1).join(' ');
    if (!SUBMENUS.has(parent)) SUBMENUS.set(parent, new Set());
    SUBMENUS.get(parent).add(parts[i]);
    if (!SUBMENUS.has(here)) SUBMENUS.set(here, new Set());
  }
}
const PARENT_DESC = { ip: 'IP addresses, DHCP, DNS, firewall', ipv6: 'IPv6', 'ipv6 firewall': 'IPv6 firewall', routing: 'Routing protocols', 'routing ospf': 'OSPF', 'routing bgp': 'BGP', 'routing filter': 'Route filters', queue: 'Speed limits', ppp: 'VPN and PPPoE logins', 'ip ipsec': 'IPsec VPN', 'system ntp': 'Time from the internet', 'interface l2tp-server': 'L2TP VPN server', 'interface pptp-server': 'PPTP VPN server', 'interface sstp-server': 'SSTP VPN server', 'interface ovpn-server': 'OpenVPN server', 'tool graphing': 'Traffic graphs', 'caps-man': 'Wi-Fi controller (older)' };

const isMenu = (path) => SUBMENUS.has(path);
const submenus = (path) => [...(SUBMENUS.get(path) || [])];
function commandsOf(path) {
  const m = MENUS[path];
  if (!m) return { export: LIST_CMDS.export };
  const base = m.k === 'none' ? { export: LIST_CMDS.export } : m.k === 'settings' ? SETTINGS_CMDS : m.k === 'readonly' ? READONLY_CMDS : LIST_CMDS;
  return { ...base, ...(m.c || {}) };
}
function describeMenu(path) {
  const m = MENUS[path];
  return m ? m.d : (PARENT_DESC[path] || 'Menu');
}
function versionNote(path) {
  const m = MENUS[path] || {};
  return [m.ros ? `RouterOS ${m.ros} only` : '', m.note || ''].filter(Boolean).join('. ');
}

// Resolve one word in a menu: exact name first, then unique prefix (as RouterOS does).
// Returns { matches: [{name, type:'menu'|'command'}], exact }.
function resolveWord(path, word) {
  const w = word.toLowerCase();
  const all = [...submenus(path).map(name => ({ name, type: 'menu' })), ...Object.keys(commandsOf(path)).map(name => ({ name, type: 'command' }))];
  const exact = all.filter(x => x.name === w);
  if (exact.length) return { matches: exact, exact: true };
  return { matches: w ? all.filter(x => x.name.startsWith(w)) : [], exact: false };
}

/*
 * Completions for the text left of the cursor. Pure: it never talks to the router. `live`
 * holds names already read ({interfaces, addressLists, interfaceLists}); `needs` says which
 * of them would help. Returns { from, items: [{text, desc, type, note}], context, needs }.
 */
function complete(input, { rosMajor = 7, live = {} } = {}) {
  const text = String(input);
  // Only the last statement or nested [ ] / { } matters.
  let start = 0, quote = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') { i++; continue; }
    if (ch === '"') quote = !quote;
    else if (!quote && /[;[{\n]/.test(ch)) start = i + 1;
  }
  if (quote) return { from: text.length, items: [], context: '', needs: null };
  const seg = text.slice(start).replace(/^\s+/, '');
  const segStart = text.length - seg.length;
  const lastSep = Math.max(seg.lastIndexOf(' '), seg.lastIndexOf('/'));
  const word = seg.slice(lastSep + 1);
  const before = seg.slice(0, lastSep + 1);
  const from = segStart + lastSep + 1;

  let path = '', command = null;
  for (const w of before.split(/[\s/]+/).filter(Boolean)) {
    if (command) break;
    if (w === '..') { path = path.split(' ').slice(0, -1).join(' '); continue; }
    const { matches, exact } = resolveWord(path, w);
    const hit = matches.length === 1 || exact ? matches[0] : null;
    if (!hit) return { from, items: [], context: path, needs: null };
    if (hit.type === 'menu') path = path ? `${path} ${hit.name}` : hit.name;
    else command = hit.name;
  }
  const allowed = (p) => { const m = MENUS[p]; return !m || !m.ros || m.ros === (rosMajor >= 7 ? 7 : 6); };
  const starts = (s) => s.toLowerCase().startsWith(word.toLowerCase());
  const context = '/' + path + (command ? ` ${command}` : '');

  if (!command) {
    const items = [
      ...submenus(path).filter(starts).map(n => ({ n, p: path ? `${path} ${n}` : n })).filter(x => allowed(x.p)).map(x => ({ text: x.n, desc: describeMenu(x.p), type: 'menu', note: versionNote(x.p) })),
      ...Object.entries(commandsOf(path)).filter(([n]) => starts(n)).map(([n, d]) => ({ text: n, desc: d, type: 'command', note: '' })),
    ];
    return { from, items, context, needs: null };
  }

  // Parameter value: complete live names.
  const eq = word.indexOf('=');
  if (eq > 0) {
    const key = word.slice(0, eq).toLowerCase(); const val = word.slice(eq + 1).replace(/^"/, '');
    const kind = INTERFACE_PARAMS.has(key) ? 'interfaces'
      : (ADDRESS_LIST_PARAMS.has(key) || (key === 'list' && /address-list$/.test(path))) ? 'addressLists'
      : (INTERFACE_LIST_PARAMS.has(key) || (key === 'list' && path === 'interface list member')) ? 'interfaceLists' : null;
    if (!kind) return { from, items: [], context, needs: null };
    const names = (live[kind] || []).filter(n => n.toLowerCase().startsWith(val.toLowerCase()));
    return { from: from + eq + 1, items: names.map(n => ({ text: /^[\w.-]+$/.test(n) ? n : `"${n.replace(/["\\$]/g, '\\$&')}"`, desc: 'On your router', type: 'value', note: '' })), context, needs: kind };
  }

  const m = MENUS[path] || {};
  const flags = FLAG_PARAMS[command] || [];
  const params = /^(add|set|save|load|send)$/.test(command) ? (m.p || '').split(' ').filter(Boolean).map(x => `${x}=`) : [];
  const used = new Set([...before.matchAll(/([\w.-]+)=/g)].map(x => `${x[1]}=`));
  const items = [...new Set([...flags, ...params])].filter(p => starts(p) && !used.has(p))
    .map(p => ({ text: p, desc: PARAMS[p.replace(/=$/, '')] || '', type: 'parameter', note: '' }));
  const wantsIface = /^(monitor|monitor-traffic|blink|cable-test|reset-mac-address)$/.test(command) && /^interface/.test(path);
  if (wantsIface) for (const n of (live.interfaces || []).filter(starts)) items.push({ text: /^[\w.-]+$/.test(n) ? n : `"${n.replace(/["\\$]/g, '\\$&')}"`, desc: 'On your router', type: 'value', note: '' });
  return { from, items, context, needs: wantsIface ? 'interfaces' : null };
}

// ---------- Guide ----------
// Risk labels are not written here: the server computes them with the same check that guards
// execution, so the label can't disagree with what happens.
const GUIDE = [
  ['System', 'See uptime, CPU and version', '/system resource print', '/system resource print'],
  ['System', 'See temperature and voltage', '/system health print', '/system health print'],
  ['System', 'See the router name', '/system identity print', '/system identity print'],
  ['System', 'Rename the router', '/system identity set name=NAME', '/system identity set name=Office'],
  ['System', 'Read the log', '/log print [where topics~"TEXT"]', '/log print where topics~"error"'],
  ['System', 'Watch the log live (Stop to end)', '/log print follow-only', '/log print follow-only'],
  ['System', 'Look for a RouterOS update', '/system package update check-for-updates', '/system package update check-for-updates'],
  ['System', 'List the files on the router', '/file print', '/file print'],
  ['System', 'Restart the router', '/system reboot', '/system reboot'],
  ['Interface', 'See every interface', '/interface print', '/interface print'],
  ['Interface', 'Watch the traffic of one interface', '/interface monitor-traffic INTERFACE', '/interface monitor-traffic ether1'],
  ['Interface', 'See the link speed of a port', '/interface ethernet monitor PORT once', '/interface ethernet monitor ether1 once'],
  ['Interface', 'See which ports belong to the LAN bridge', '/interface bridge port print', '/interface bridge port print'],
  ['Interface', 'Write a note on an interface', '/interface comment INTERFACE comment="TEXT"', '/interface comment ether2 comment="Printer"'],
  ['Interface', 'Turn an interface off', '/interface disable INTERFACE', '/interface disable ether5'],
  ['IP', "See the router's addresses", '/ip address print', '/ip address print'],
  ['IP', 'See the routes', '/ip route print', '/ip route print'],
  ['IP', 'See which device has which address', '/ip arp print', '/ip arp print'],
  ['IP', 'See the DNS settings', '/ip dns print', '/ip dns print'],
  ['IP', 'Empty the DNS cache', '/ip dns cache flush', '/ip dns cache flush'],
  ['IP', 'See how the router can be managed', '/ip service print', '/ip service print'],
  ['Firewall', 'See the firewall rules', '/ip firewall filter print', '/ip firewall filter print'],
  ['Firewall', 'See which rules are used', '/ip firewall filter print stats', '/ip firewall filter print stats'],
  ['Firewall', 'See port forwarding and internet sharing', '/ip firewall nat print', '/ip firewall nat print'],
  ['Firewall', 'Add an address to a list', '/ip firewall address-list add list=LIST address=ADDRESS', '/ip firewall address-list add list=printers address=192.168.88.50'],
  ['Firewall', 'Count the open connections', '/ip firewall connection print count-only', '/ip firewall connection print count-only'],
  ['DHCP', 'See devices and their addresses', '/ip dhcp-server lease print', '/ip dhcp-server lease print'],
  ['DHCP', 'Always give a device the same address', '/ip dhcp-server lease make-static [find address=ADDRESS]', '/ip dhcp-server lease make-static [find address=192.168.88.50]'],
  ['DHCP', 'See the address from your internet provider', '/ip dhcp-client print detail', '/ip dhcp-client print detail'],
  ['Wireless', 'See connected Wi-Fi devices (newer models, RouterOS 7.13+)', '/interface wifi registration-table print', '/interface wifi registration-table print'],
  ['Wireless', 'See connected Wi-Fi devices (older models)', '/interface wireless registration-table print', '/interface wireless registration-table print'],
  ['Wireless', 'See the Wi-Fi settings (newer models)', '/interface wifi print', '/interface wifi print'],
  ['VPN', 'See WireGuard devices (RouterOS 7)', '/interface wireguard peers print', '/interface wireguard peers print'],
  ['VPN', 'See connected VPN users', '/ppp active print', '/ppp active print'],
  ['VPN', 'See IPsec connections', '/ip ipsec active-peers print', '/ip ipsec active-peers print'],
  ['Queues', 'See the speed limits', '/queue simple print', '/queue simple print'],
  ['Queues', 'Limit the speed of one device', '/queue simple add name=NAME target=ADDRESS max-limit=UPLOAD/DOWNLOAD', '/queue simple add name=tv target=192.168.88.60 max-limit=5M/20M'],
  ['Tools', 'Check whether an address answers', '/ping ADDRESS [count=N]', '/ping 1.1.1.1 count=4'],
  ['Tools', 'Show the path to an address', '/tool traceroute ADDRESS count=1', '/tool traceroute 1.1.1.1 count=1'],
  ['Tools', 'Watch who uses an interface', '/tool torch interface=INTERFACE', '/tool torch interface=bridge'],
  ['Tools', 'See what keeps the CPU busy', '/tool profile', '/tool profile'],
].map(([category, purpose, syntax, example]) => ({ category, purpose, syntax, example }));

module.exports = { TREE_VERSION, MENUS, GUIDE, isMenu, submenus, commandsOf, describeMenu, versionNote, resolveWord, complete };
