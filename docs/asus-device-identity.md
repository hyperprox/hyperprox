# ASUS device identity: what is read, and what would need the router

HyperProx names the devices an ASUS router lists from clues it can read without touching the devices
(see **Who is each device** in [plugins/asus-routers.md](plugins/asus-routers.md)). This note covers the one clue it cannot read.

## DHCP option 55 (parameter request list)

The list of options a device asks for when it requests an address is the strongest operating-system
fingerprint there is: Android, iOS, Windows, macOS, Linux and most smart-home chips each ask in their own
order. RouterOS shows a lease's host name, client id and vendor class (option 60), but not option 55.

The only way to see it on a MikroTik router is a DHCP **lease script**, which is a change to the router.
HyperProx never adds one. If you decide you want it, RouterOS 7 hands a lease script the request's options
as `$"lease-options"`, so one line on the DHCP server logs the device's MAC, its vendor class (option 60)
and its option list (option 55) and nothing else:

```
/ip dhcp-server set [find name=<your-server>] lease-script=":if (\$leaseBound=1) do={ :log info (\"hpx-dhcp \" . \$leaseActMAC . \" 60=\" . (\$\"lease-options\"->\"60\") . \" 55=\" . (\$\"lease-options\"->\"55\")) }"
```

This line has not been run anywhere. Prove it on an isolated CHR first, and check that your RouterOS
version exposes `lease-options`; a script that errors only logs an error, but the router is yours to
protect. HyperProx does not read that log yet: until it does, the host name and the vendor class (option 60,
read from the lease list) are what it uses.

## Models and product lines

Smart-home gear usually names itself by its model ("HS105", "KL110", "Tapo_C200", "Nest-Mini"). HyperProx reads that model
name from the host name and checks it against the maker in the MAC address block. If both agree, the device is shown as
identified ("TP-Link Kasa smart plug (HS105)") with the right icon. If the maker is unknown, it is shown as a guess. If the
maker is a different one, the name is ignored. The table is in `apps/api/src/lib/asus/identify/models.ts`: one line per
product family (Kasa and Tapo, Nest, Echo, Roku, Sonos, Hue, Wyze, Sonoff, Shelly, printers, MikroTik, Ubiquiti, Omada and
more). A name you give a device always wins; the product line is still shown under it.
