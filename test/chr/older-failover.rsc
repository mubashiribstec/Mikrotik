# A hand-made failover script for three IPsec tunnels, as found on real routers: XploBox must
# recognise it and be able to take over from it. Example addresses only.
{
:local oldN {"one";"two";"three"}
:local newN {"VPN1-Line1";"VPN2-Line2";"VPN3-Line3"}
:local loc {"198.51.100.2";"203.0.113.2";"198.51.100.66"}
:local rem {"192.0.2.11";"192.0.2.22";"192.0.2.11"}

# ---------- 1) Checks only, no changes ----------
:foreach want in=$loc do={
  :local found false
  :foreach a in=[/ip address find where disabled=no] do={
    :local t [:tostr [/ip address get $a address]]
    :if ([:pick $t 0 [:find $t "/"]] = $want) do={ :set found true }
  }
  :if ($found = false) do={ :error ("STOPPED, nothing changed: IP " . $want . " is not on this router") }
}
:for i from=0 to=2 do={
  :local o ($oldN->$i)
  :local n ($newN->$i)
  :if (([:len [/ip ipsec peer find where name=$o]] + [:len [/ip ipsec peer find where name=$n]]) = 0) do={
    :error ("STOPPED, nothing changed: IPsec peer " . $o . " not found")
  }
}
:if ([:len [/ip ipsec profile find where name="LAB-VPN"]] = 0) do={ :error "STOPPED, nothing changed: IPsec profile LAB-VPN not found" }
:if ([:len [/ip ipsec proposal find where name="LAB-VPN"]] = 0) do={ :error "STOPPED, nothing changed: IPsec proposal LAB-VPN not found" }

# ---------- 2) Remove older failover scripts ----------
/system scheduler remove [find where name="vpn-failover-check"]
/system scheduler remove [find where name="vpn-failover"]
/system script remove [find where name="vpn-failover-reset"]
/system script remove [find where name="vpn-failover"]
/system script remove [find where name="vpn-next"]

# ---------- 3) Peers: switch all peers off, then set the three ----------
:foreach p in=[/ip ipsec peer find] do={
  :local t [:tostr [/ip ipsec peer get $p address]]
  :if (($t ~ "192.0.2.11") || ($t ~ "192.0.2.22")) do={ /ip ipsec peer disable $p }
}
/ip ipsec profile set [find where name="LAB-VPN"] dpd-interval=10s dpd-maximum-failures=3
:for i from=0 to=2 do={
  :local o ($oldN->$i)
  :local n ($newN->$i)
  :local id [/ip ipsec peer find where name=$n]
  :if ([:len $id] = 0) do={ :set id [/ip ipsec peer find where name=$o] }
  /ip ipsec peer set $id name=$n address=(($rem->$i) . "/32") local-address=($loc->$i) exchange-mode=aggressive profile=LAB-VPN
  :if ([:len [/ip ipsec identity find where peer=$n]] = 0) do={
    :put ("WARNING: no identity (pre-shared key) found for " . $n)
  }
}

# ---------- 4) One policy, which the script moves between peers ----------
:local keep ""
:local haveKeep false
:foreach p in=[/ip ipsec policy find] do={
  :if ([:tostr [/ip ipsec policy get $p dst-address]] = "192.168.77.0/24") do={
    :if ($haveKeep = false) do={ :set keep $p; :set haveKeep true } else={
      /ip ipsec policy set $p disabled=yes comment="old VPN policy - not used"
    }
  }
}
:if ($haveKeep = false) do={
  /ip ipsec policy add src-address=192.168.88.0/24 dst-address=192.168.77.0/24 tunnel=yes proposal=LAB-VPN peer="VPN1-Line1" comment="LAB-VPN-AUTO"
} else={
  /ip ipsec policy set $keep src-address=192.168.88.0/24 tunnel=yes proposal=LAB-VPN peer="VPN1-Line1" comment="LAB-VPN-AUTO" disabled=no
}

# ---------- 5) Routes to the two gateways ----------
:if ([:len [/ip route find where comment="VPN-RT-A"]] = 0) do={
  :if ([:len [/ip route find where comment="old route A"]] > 0) do={
    /ip route set [find where comment="old route A"] comment="VPN-RT-A"
  } else={
    /ip route add dst-address=192.0.2.11/32 gateway=198.51.100.1 distance=1 comment="VPN-RT-A"
  }
}
:if ([:len [/ip route find where comment="VPN-RT-B"]] = 0) do={
  :if ([:len [/ip route find where comment="old route B"]] > 0) do={
    /ip route set [find where comment="old route B"] comment="VPN-RT-B"
  } else={
    /ip route add dst-address=192.0.2.22/32 gateway=203.0.113.1 distance=1 comment="VPN-RT-B"
  }
}
:foreach r in=[/ip route find where dst-address=192.0.2.11/32] do={
  :if (([/ip route get $r distance] < 250) && ([:tostr [/ip route get $r comment]] != "VPN-RT-A")) do={ :put "WARNING: another route to 192.0.2.11 exists, remove it" }
}
:foreach r in=[/ip route find where dst-address=192.0.2.22/32] do={
  :if (([/ip route get $r distance] < 250) && ([:tostr [/ip route get $r comment]] != "VPN-RT-B")) do={ :put "WARNING: another route to 192.0.2.22 exists, remove it" }
}
/ip route set [find where comment="VPN-RT-A"] gateway=198.51.100.1 disabled=no
/ip route set [find where comment="VPN-RT-B"] gateway=203.0.113.1 disabled=no

# ---------- 6) Keep the router's own VPN packets out of masquerade ----------
:if ([:len [/ip firewall nat find where comment="VPN-AUTO keep source IP (A)"]] = 0) do={
  :local r [/ip firewall nat find where chain=srcnat and dynamic=no]
  /ip firewall nat add chain=srcnat action=accept src-address-type=local dst-address=192.0.2.11 comment="VPN-AUTO keep source IP (A)" place-before=($r->0)
}
:if ([:len [/ip firewall nat find where comment="VPN-AUTO keep source IP (B)"]] = 0) do={
  :local r [/ip firewall nat find where chain=srcnat and dynamic=no]
  /ip firewall nat add chain=srcnat action=accept src-address-type=local dst-address=192.0.2.22 comment="VPN-AUTO keep source IP (B)" place-before=($r->0)
}

# ---------- 7) Failover script ----------
/system script add name=vpn-failover policy=read,write,test comment="VPN auto-failover" source={
:global vpnFail
:global vpnForce
:global vpnTries
:local names {"VPN1-Line1";"VPN2-Line2";"VPN3-Line3"}
:local gws {"198.51.100.1";"203.0.113.1";"198.51.100.65"}
:local rts {"VPN-RT-A";"VPN-RT-B";"VPN-RT-A"}
:if ([:typeof $vpnFail] != "num") do={ :set vpnFail (0 - 3) }
:if ([:typeof $vpnTries] != "num") do={ :set vpnTries 0 }
:if ([:typeof $vpnForce] != "bool") do={ :set vpnForce false }
:local ok false
:local valid 0
:foreach e in=[/ip firewall address-list find where list="VPN-PING" and disabled=no] do={
  :local h [:toip [/ip firewall address-list get $e address]]
  :if ([:typeof $h] = "ip") do={
    :set valid ($valid + 1)
    :if ($ok = false) do={
      :local got 0
      :do { :set got [/ping address=$h src-address=192.168.88.1 count=3] } on-error={ :set got 0 }
      :if ($got > 0) do={ :set ok true }
    }
  }
}
:if ($valid = 0) do={
  :set ok true
  :log warning "VPN failover: no valid IP in address list VPN-PING, tunnel not checked"
}
:if ($ok) do={
  :set vpnFail 0
  :set vpnTries 0
} else={
  :set vpnFail ($vpnFail + 1)
  :if ($vpnFail > 0) do={ :log warning ("VPN failover: check failed " . $vpnFail . "/2") }
}
:if (($vpnFail >= 2) || $vpnForce) do={
  :local cur 2
  :for i from=0 to=2 do={
    :local n ($names->$i)
    :foreach p in=[/ip ipsec peer find where name=$n] do={
      :if ([/ip ipsec peer get $p disabled] = false) do={ :set cur $i }
    }
  }
  :local nxt 9
  :for i from=1 to=2 do={
    :local c (($cur + $i) % 3)
    :if ($nxt = 9) do={
      :local g [:toip ($gws->$c)]
      :local got 0
      :do { :set got [/ping address=$g count=3] } on-error={ :set got 0 }
      :if ($got > 0) do={ :set nxt $c } else={
        :log warning ("VPN failover: skipping " . ($names->$c) . ", ISP gateway not answering")
      }
    }
  }
  :set vpnFail 0
  :if ($nxt = 9) do={
    :log error "VPN failover: no other ISP gateway answers, staying on current tunnel"
  } else={
    :local new ($names->$nxt)
    :local rt ($rts->$nxt)
    :local g [:toip ($gws->$nxt)]
    :local a [:len [/ip ipsec policy find where comment="LAB-VPN-AUTO"]]
    :local b [:len [/ip route find where comment=$rt]]
    :local c [:len [/ip ipsec peer find where name=$new]]
    :if (($a = 0) || ($b = 0) || ($c = 0)) do={
      :log error ("VPN failover: cannot switch to " . $new . ", its policy, route or peer is missing. Nothing changed")
    } else={
      :foreach n in=$names do={ /ip ipsec peer disable [find where name=$n] }
      :do {
        /ip route set [find where comment=$rt] gateway=$g
        /ip ipsec policy set [find where comment="LAB-VPN-AUTO"] peer=$new
        /ip ipsec installed-sa flush
      } on-error={ :log error "VPN failover: error while changing route or policy" }
      /ip ipsec peer enable [find where name=$new]
      :log warning ("VPN failover: switched to " . $new)
      :set vpnFail (0 - 3)
      :if ($vpnForce = false) do={ :set vpnTries ($vpnTries + 1) }
      :if ($vpnTries >= 3) do={
        :set vpnTries 0
        :set vpnFail (0 - 15)
        :log error "VPN failover: 3 switches without success, next switch in about 5 minutes. Check client side and VPN-PING devices"
      }
    }
  }
  :set vpnForce false
}
}

# Manual switch to the next tunnel, for testing
/system script add name=vpn-next policy=read,write,test comment="VPN: move to next tunnel now" source={
:global vpnForce
:set vpnForce true
/system script run vpn-failover
}

# ---------- 8) Scheduler, disabled until tested ----------
/system scheduler add name=vpn-failover interval=20s policy=read,write,test disabled=yes comment="VPN auto-failover" on-event="/system script run vpn-failover"

# ---------- 9) Start on VPN1 ----------
/ip ipsec installed-sa flush
/ip ipsec peer enable [find where name="VPN1-Line1"]
:put "DONE: VPN1 is active. Test all three tunnels, then enable the vpn-failover scheduler."
}
