# Firewall

The **Firewall** page (Cluster, in the menu) is the Proxmox firewall at every level in one place, and it works at phone width. A remote cluster has its own copy under that cluster's page.

## Levels and tabs

Pick **Datacenter**, a **Node**, a **Guest** or a **Security group**.

- **Rules.** One card per rule, with a plain-English line first ("Allow TCP 443 from anywhere to this guest") and the details under it. Add, change, turn on or off, move up or down, delete. Rules are checked from the top and the first match wins.
- **Options.** The settings that matter: the datacenter switch and its default for incoming, outgoing and passing-through traffic; a node's switch, logging and the smurf and TCP-flag filters; a guest's switch, defaults, logging, DHCP, and the address filters.
- **Aliases** (datacenter and guests): a name for an address or network, so a rule reads "from office".
- **IP sets** (datacenter and guests): a list of addresses a rule can use as one name, with exceptions.
- **Security groups** (datacenter): named sets of rules you apply on the datacenter, a node or a guest.

Datacenter rules apply to the nodes only. A guest is filtered only by its own rules, and only when its own firewall is on and the firewall is ticked on its network device.

## Making a change safely

A wrong rule can cut HyperProx off from the cluster, or cut the nodes off from each other, so nothing is sent as you click.

1. **Stage.** Every edit goes into the **Your changes** tray as a plain-English line. A change covers one place at a time (the datacenter with its security groups, one node, or one guest), up to 20 edits. You can remove any line.
2. **Check for lock-out.** HyperProx works out, for each way in that matters, whether it is open now and after your change: HyperProx to every node's web page and SSH, your own browser to the nodes, the nodes to each other (the cluster link), Ceph between nodes, Tailscale where a node has it, and HyperProx's own web page when you edit its guest.
   - A problem that **cannot be overridden** (HyperProx to a node's web page, or the cluster link between nodes) is red and has no box. A cut cluster link makes the nodes fence themselves within a minute, before any undo could run. Change the rules until it goes away.
   - A **warning** needs its own "I understand, apply anyway" box.
   - The check is made node pair by node pair, so cutting one pair is a problem even when the others are fine. On a problem that cannot be overridden, going from "unsure" to "blocked" counts too. If HyperProx cannot read the list of nodes, or a node's address or network, it refuses to check or apply and says which node.
   - Turning the **datacenter firewall on** also asks you to type `turn on the firewall`, because it starts filtering on every node at once.
3. **Apply.** You confirm on the page. HyperProx reads the firewall again, refuses if it changed since you checked, and runs the check once more before it writes anything. Only one change can be waiting at a time.
4. **Keep or undo.** A banner at the top counts down from 3 minutes: **Keep these changes** or **Undo now**. If nobody presses Keep, the change is undone on its own. The countdown runs on the server, so it is the same after a reload or in another browser, and it still runs if you close the page. HyperProx also arms a second undo on the node itself, which puts the old file back even if HyperProx stops; the banner says whether that one is armed. Keep first proves HyperProx can still reach Proxmox.

If the undo on the node cannot be set up, the change is refused. Ticking **apply without the undo on the node** goes ahead anyway; it is written to the audit log and named in the confirmation. Every write carries Proxmox's own digest, so Proxmox refuses it if someone else changed the file first. Before the undo puts the old rules back it checks that the file is still the one HyperProx wrote. If somebody changed it since, HyperProx does **not** undo (that would erase their edit): the banner says so, an alert is sent, and an admin presses **I have looked** to close it.

If a change fails halfway, everything is put back at once.

## Who can do what

Reading, including what is waiting to be kept, needs the operator role. Staging, checking, applying, Keep and Undo are admin only, are confirmed on the page, are never accepted from an API token, and are written to the audit log whether they worked, were refused, were kept or were undone. A viewer or operator sees the page read-only with one line saying who can change it.

## Proxmox privileges

HyperProx's Proxmox token needs `Sys.Audit` to read, `Sys.Modify` on `/` to change the datacenter and node firewalls, and `VM.Config.Network` on a guest to change its firewall. When one is missing, the message names it. HyperProx does not grant privileges itself.

The plan for what comes next is in [Replacing the Proxmox web interface](../roadmap/replace-proxmox-ui.md).
