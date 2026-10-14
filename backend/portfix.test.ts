import { describe, expect, it } from 'vitest'
import { composeOverride, conflictPort, portIn, withPort } from './portfix'

describe('port in use', () => {
  it('reads the port from the servers that fail', () => {
    expect(conflictPort('error when starting dev server: Error: Port 5173 is already in use')).toBe(5173)
    expect(conflictPort('Error: listen EADDRINUSE: address already in use :::3000')).toBe(3000)
    expect(conflictPort('Error: listen EADDRINUSE: address already in use 127.0.0.1:8080')).toBe(8080)
    expect(conflictPort("ERROR:    [Errno 48] error while attempting to bind on address ('127.0.0.1', 8000): address already in use")).toBe(8000)
    expect(conflictPort('Address already in use - bind(2) for "127.0.0.1" port 3000 (Errno::EADDRINUSE)')).toBe(3000)
    expect(conflictPort('listen tcp :8080: bind: address already in use')).toBe(8080)
    expect(conflictPort('Error response from daemon: driver failed programming external connectivity: Bind for 0.0.0.0:8080 failed: port is already allocated')).toBe(8080)
    expect(conflictPort('Port 5000 is in use by another program. Either identify and stop that program, or start the server with a different port.')).toBe(5000)
    expect(conflictPort('Web server failed to start. Port 8080 was already in use.')).toBe(8080)
  })
  it('knows a taken port without its number, and ignores servers that move on their own', () => {
    expect(conflictPort('Error: That port is already in use.')).toBe(-1)
    expect(conflictPort('OSError: [Errno 48] Address already in use')).toBe(-1)
    expect(conflictPort('Port 5173 is in use, trying another one...')).toBeNull()
    expect(conflictPort(' ⚠ Port 3000 is in use, trying 3001 instead.')).toBeNull()
    expect(conflictPort('  ➜  Local:   http://localhost:5173/')).toBeNull()
  })
  it('finds the port a command names', () => {
    expect(portIn('python manage.py runserver 8080')).toBe(8080)
    expect(portIn('python manage.py runserver')).toBe(8000)
    expect(portIn('uvicorn main:app --port 9000')).toBe(9000)
    expect(portIn('php -S localhost:8000')).toBe(8000)
    expect(portIn('cargo run')).toBeNull()
  })
})

describe('moving a command to another port', () => {
  it('swaps a port the command names', () => {
    expect(withPort('uvicorn main:app --port 8080', 8080, 8081)).toBe('uvicorn main:app --port 8081')
    expect(withPort('python manage.py runserver 0.0.0.0:8080', 8080, 8081)).toBe('python manage.py runserver 0.0.0.0:8081')
    expect(withPort('PORT=3000 node server.js', 3000, 3001)).toBe('PORT=3001 node server.js')
    expect(withPort('ping 10.0.0.3000', 3000, 3001)).toBe('PORT=3001 ping 10.0.0.3000')
  })
  it('moves only the host side of a docker mapping', () => {
    expect(withPort('docker run -p 8080:8080 nginx', 8080, 8081)).toBe('docker run -p 8081:8080 nginx')
    expect(withPort('docker run --publish=127.0.0.1:5432:5432 postgres', 5432, 5433)).toBe('docker run --publish=127.0.0.1:5433:5432 postgres')
    expect(withPort('docker run nginx', 8080, 8081)).toBeNull()
    expect(withPort('docker compose up', 8080, 8081)).toBeNull()
  })
  it('passes the port to a package script the way its tool takes it', () => {
    expect(withPort('pnpm dev', 5173, 5174, { dev: 'vite' })).toBe('PORT=5174 pnpm dev --port 5174 --strictPort')
    expect(withPort('npm run dev', 3000, 3001, { dev: 'next dev' })).toBe('PORT=3001 npm run dev -- -p 3001')
    expect(withPort('yarn dev', 4321, 4322, { dev: 'astro dev' })).toBe('PORT=4322 yarn dev --port 4322 --strictPort')
    expect(withPort('npm start', 3000, 3001, { start: 'node server.js' })).toBe('PORT=3001 npm start')
    expect(withPort('pnpm dev', 5173, 5174, { dev: 'concurrently "vite" "node api"' })).toBe('PORT=5174 pnpm dev')
    expect(withPort('pnpm dev', 3000, 3001, {})).toBe('PORT=3001 pnpm dev')
  })
  it('runs a script that names the port itself straight, with the number swapped', () => {
    expect(withPort('pnpm dev', 3000, 3001, { dev: 'vite --port 3000' })).toBe('pnpm exec vite --port 3001')
    expect(withPort('npm run dev', 3000, 3001, { dev: 'next dev -p 3000' })).toBe('npx --no-install next dev -p 3001')
    expect(withPort('pnpm dev', 3000, 3001, { dev: 'tsc && vite --port 3000' })).toBeNull()
  })
  it('handles make, direct tools and the rest', () => {
    expect(withPort('make dev', 8080, 8081)).toBe('make dev PORT=8081')
    expect(withPort('npx vite', 5173, 5174)).toBe('PORT=5174 npx vite --port 5174 --strictPort')
    expect(withPort('python manage.py runserver', 8000, 8001)).toBe('PORT=8001 python manage.py runserver 8001')
    expect(withPort('bin/rails s', 3000, 3001)).toBe('PORT=3001 bin/rails s -p 3001')
    expect(withPort('go run .', 8080, 8081)).toBe('PORT=8081 go run .')
  })
})

describe('compose override', () => {
  const yaml = `name: shop
services:
  db:
    image: postgres
    ports:
      - "5432:5432"
  web:
    build: .
    ports:
      - "127.0.0.1:8080:80"
      - 9229:9229
    environment:
      A: b
volumes:
  data:
`
  it("replaces the service's port list with the one port moved", () => {
    expect(composeOverride(yaml, 8080, 8081)).toBe('services:\n  web:\n    ports: !override\n      - "127.0.0.1:8081:80"\n      - "9229:9229"\n')
    expect(composeOverride(yaml, 5432, 5433)).toBe('services:\n  db:\n    ports: !override\n      - "5433:5432"\n')
    expect(composeOverride(yaml, 3000, 3001)).toBeNull()
  })
})
