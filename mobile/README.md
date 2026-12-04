# NEXUS HOST Android application

This is the native Expo/React Native Android client for NEXUS HOST. It is intentionally inside the same repository as the Express backend and uses the same `/v1` REST API, JWT authentication, project records, bot records, billing state, API keys, and customer isolation as the web dashboard.

## Local development

```bash
cd mobile
npm install
npx expo start
```

Set `expo.extra.apiBaseUrl` in `app.json` to the reachable API origin. For an Android emulator, a local server commonly uses `http://10.0.2.2:3000/v1`; for a device, use an HTTPS tunnel or the host's LAN address.

## Build an installable APK

Install EAS CLI and authenticate with an Expo account:

```bash
npm install --global eas-cli
eas login
cd mobile
eas build:configure
npm run build:preview
```

The `preview` profile produces an installable APK. The `production` profile produces an Android App Bundle for Play distribution:

```bash
npm run build:production
```

Before release, replace the placeholder Android package signing configuration with the ADEZ TECH release keystore managed by your organization. Never commit signing keys or API secrets.

## Implemented client workflows

- Secure login using the shared NEXUS HOST JWT endpoint.
- Monochrome dashboard and bottom navigation.
- Project list, deployment status, redeploy actions, and ZIP selection/upload.
- Bot list, restart/stop controls, and notification permission/device registration.
- Wallet/billing state from the shared account endpoint.
- API-key listing and one-time secret generation.
- Domain search request against the real backend; purchase/DNS remain disabled until a registrar adapter is configured.

Remote push delivery requires configuring Expo Push Service credentials and a backend delivery worker. Permission and device registration are real, but the app does not fabricate notifications when that provider is absent.
