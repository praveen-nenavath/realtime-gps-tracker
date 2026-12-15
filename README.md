# Trail Log – GPS check-in / check-out tracker

Backend: Node.js + Express + SQLite (`server.js`)
Frontend: Leaflet + OpenStreetMap map (`public/index.html`)

## Run (Windows PowerShell)
    npm install
    $env:JWT_SECRET="your-long-random-secret"; npm start
Open http://localhost:3000

Mac/Linux: `JWT_SECRET=your-long-random-secret npm start`

Generate a secret:
    node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"

## Phone GPS
Browsers allow GPS only on HTTPS (or localhost). Deploy to Render/Railway/Fly.io,
or for a quick test run `npx localtunnel --port 3000` and open the https link on your phone.

## Folder layout
    trail-log/
      server.js        backend API + database
      package.json
      public/index.html  frontend (map, arrow, nearby places, history)
