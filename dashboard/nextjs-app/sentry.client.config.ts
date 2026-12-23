// This file configures the initialization of Sentry on the client.
// The config you add here will be used whenever a users loads a page in their browser.
// https://docs.sentry.io/platforms/javascript/guides/nextjs/

import * as Sentry from "@sentry/nextjs";

Sentry.init({
  dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
  enabled: Boolean(process.env.NEXT_PUBLIC_SENTRY_DSN),
  sendDefaultPii: false,
  environment: process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT ?? "production",

  // Keep observability volume bounded in production.
  tracesSampleRate: Number(process.env.NEXT_PUBLIC_SENTRY_TRACES_SAMPLE_RATE ?? "0.05"),

  // Setting this option to true will print useful information to the console while you're setting up Sentry.
  debug: false,

  // Configure client integrations


  // Session Replay
  replaysSessionSampleRate: 0.0, // Disable routine replay collection
  replaysOnErrorSampleRate: 0.1, // Sample 10% of sessions with errors

  integrations: [
    Sentry.replayIntegration({
      // Mask all text content and user input
      maskAllText: true,
      blockAllMedia: true,
    }),
  ],
});



