---
title: "Backups and restores"
description: "The Backups page (Cluster, in the menu) is the Proxmox backup pages in one place, and it works at phone width."
group: "backup"
try: "https://demo.hyperprox.dev/backups"
heroShot: "backups"
diagram: "backups"
steps:
  - title: "Find the guests nothing covers"
    text: "The Overview tab lists guests that are in no enabled job. Each one offers the jobs it may join, New job for it and Back up now."
    shot: "backups-uncovered"
  - title: "Run or change a job"
    text: "The Jobs tab shows every job with its schedule and what it keeps. Edit, turn off, run now or delete: each change asks you to confirm and is written to the audit log."
    shot: "backups-jobs"
  - title: "Make a new job"
    text: "New backup job asks for a name, when (Proxmox calendar words work, such as sun 01:00), where to, the mode and compression, and which guests: chosen guests, all guests or a pool."
    shot: "backups-newjob"
  - title: "Restore from any backup"
    text: "The Backups tab lists every backup on every storage, with Restore, Files, Note, Protect and Remove beside each."
    shot: "backups-restore"
shots:
  - id: "backups"
    url: "/backups"
    file: "backups.webp"
  - id: "backups-uncovered"
    url: "/backups"
    file: "backups-uncovered.webp"
    selector: "section:has(h2:has-text(\"Not backed up\"))"
    mark: "button:has-text(\"Back up now\")"
  - id: "backups-jobs"
    url: "/backups"
    file: "backups-jobs.webp"
    click: "button:has-text(\"Jobs\")"
    crop:
      - 248
      - 410
      - 1140
      - 490
    mark: "button:has-text(\"Run now\")"
  - id: "backups-restore"
    url: "/backups"
    file: "backups-restore.webp"
    click: "button:has-text(\"Backups\"):not(:has-text(\"Not\"))"
    crop:
      - 248
      - 410
      - 1140
      - 490
    mark: "button:has-text(\"Restore\")"
  - id: "backups-newjob"
    url: "/backups"
    file: "backups-newjob.webp"
    click:
      - "button:has-text(\"Jobs\")"
      - "button:has-text(\"New backup job\")"
    selector: "[role=dialog]"
    mark: "button:has-text(\"Create job\")"
---
Body.
