# Availability Calendar (Multi-Person)

Real-time availability calendar for events. Create an event, share the code, and let multiple people mark dates from different devices.

## Stack

- React + TypeScript + Vite
- Firebase Firestore (real-time sync)

## Local Setup

1. Install dependencies:

```bash
npm install
```

2. Copy env template and fill values from your Firebase web app:

```bash
cp .env.example .env
```

Required variables:

- `VITE_FIREBASE_API_KEY`
- `VITE_FIREBASE_AUTH_DOMAIN`
- `VITE_FIREBASE_PROJECT_ID`
- `VITE_FIREBASE_STORAGE_BUCKET`
- `VITE_FIREBASE_MESSAGING_SENDER_ID`
- `VITE_FIREBASE_APP_ID`

3. Run dev server:

```bash
npm run dev
```

## Firestore Data Model

- `events/{eventCode}`
  - `name: string`
  - `createdAt: timestamp`
  - `updatedAt: timestamp`
- `events/{eventCode}/participants/{participantId}`
  - `name: string`
  - `availability: { [yyyy-mm-dd]: true }`
  - `updatedAt: timestamp`

## Firestore Security Rules (Starter)

Use stricter auth-based rules for production. This starter allows public event collaboration by code:

```txt
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /events/{eventId} {
      allow read, write: if true;

      match /participants/{participantId} {
        allow read, write: if true;
      }
    }
  }
}
```

## Netlify Deployment

1. Push this project to GitHub.
2. Create a Netlify site from the repo.
3. Build settings:
   - Build command: `npm run build`
   - Publish directory: `dist`
4. Add all `VITE_FIREBASE_*` variables in Netlify Site Settings -> Environment Variables.
5. Redeploy.

## Notes

- Event codes are 6 characters.
- Returning users on the same browser are mapped to their previous participant entry for an event using localStorage.
- Common dates are highlighted and counted automatically.
