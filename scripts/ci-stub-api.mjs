#!/usr/bin/env node
// A stand-in API for the CI screen check of the real frontend build: it says an owner is signed in and answers
// everything else with an empty object. Invented data only; it listens on loopback and does nothing else.
import http from 'node:http'

const PORT = Number(process.env.STUB_API_PORT || 3002)
http.createServer((req, res) => {
  const u = req.url.split('?')[0]
  res.setHeader('content-type', 'application/json')
  if (u === '/api/auth/status') return res.end(JSON.stringify({ locked: false, bootstrapped: true, reachable: true, user: { email: 'owner@example.test', role: 'owner' } }))
  if (u.includes('running-jobs')) return res.end('{"running":[]}')
  res.end('{}')
}).listen(PORT, '127.0.0.1')
