---
title: "Proxies"
description: "HyperProx drives reverse proxies through one interface (apps/api/src/lib/proxy)."
group: "network"
try: "https://demo.hyperprox.dev/proxy"
heroShot: "proxy"
diagram: "proxy"
shots:
  - id: "proxy"
    url: "/proxy"
    file: "proxy.webp"
  - id: "dns"
    url: "/dns"
    file: "dns.webp"
    crop:
      - 240
      - 56
      - 1200
      - 330
    mark: "button:has-text(\"New Record\")"
  - id: "dns-providers"
    url: "/dns"
    file: "dns-providers.webp"
    crop:
      - 240
      - 380
      - 1200
      - 340
    mark: "text=GoDaddy"
steps:
  - title: "Start from the Proxy page"
    text: "Every proxy you run is a row in one table."
    shot: "proxy"
  - title: "Then the DNS records"
    text: "New Record adds a record at the provider that holds the domain."
    shot: "dns"
---
Body.
