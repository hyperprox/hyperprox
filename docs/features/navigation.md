# Using HyperProx

### Finding your way around

A **top bar** runs across every page. From left to right it holds the HyperProx logo (back to the
Dashboard), **Search** (press **Ctrl+K**, **Cmd+K** on a Mac, or **/** when you are not typing), a live dot
(green while HyperProx answers; it asks every 15 seconds, and goes to Offline when it does not or your
browser is offline; pages that read their data once read it again when it is back), the **Update
available** chip when there is one, the **alerts bell**, the **vault lock** and your **account menu**.

- **Search** jumps to any page, setting, plug-in, node or guest by name or topic, and runs actions: lock the
  vault, sign out, a new container or VM (admins), open the AI panel, or see the current alerts. Arrows move,
  Enter goes, Escape closes.
- **The alerts bell** shows how many alerts are firing now, coloured by the worst, and lists the newest with a
  link to Monitoring.
- **The vault lock** is an open lock while the vault is unlocked and a closed one while it is locked. Owners and
  admins lock it with one click, which signs everyone out; if an update, plug-in job or file copy is still
  running it asks first.
- **The account menu** shows who is signed in and their role, Settings, the theme (Auto follows your system,
  Light or Dark), **Sign out**, and the HyperProx version.

The **side menu** is navigation only. Its sections are **Overview** (Dashboard, Command center, Monitoring),
**Cluster** (Infrastructure, Storage, Backups, Updates, High availability, Load balancing), **Network**
(Certificates, DNS, Proxy, VPN & remote access), **Apps** (Websites, Catalogue, Terminal, AI assistant) and
**Plug-ins** (the gallery, then each plug-in you have set up), with **Settings** pinned at the foot. Each section
folds; the one you are on opens by itself, and HyperProx remembers the rest for each person who signs in on that
browser. Overview and Cluster start open. On a wide screen the menu folds to icons; under 900 px it is a drawer
opened by the menu button in the top bar. Focus stays in the drawer while it is open, and Escape closes it.


## On a phone

The interface is responsive and installs as an app: **Add to Home Screen** in Safari (iOS) or Chrome
(Android), or the install icon in Chrome and Edge on Windows and macOS. The service worker caches
static files only, never live data.
