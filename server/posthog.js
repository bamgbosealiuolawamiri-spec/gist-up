import { PostHog } from "posthog-node";

const posthogKey = process.env.POSTHOG_PROJECT_TOKEN;
const posthogHost = process.env.POSTHOG_HOST;
const isProduction = process.env.NODE_ENV === "production";

if (!posthogKey && !isProduction) {
  console.warn("POSTHOG_PROJECT_TOKEN variable required by PostHog is missing or un-configured, this causes events to be silently missed. This error stops appearing once POSTHOG_PROJECT_TOKEN is configured");
}

if (!posthogHost && !isProduction) {
  console.warn("POSTHOG_HOST variable required by PostHog is missing or un-configured, this causes events to be silently missed. This error stops appearing once POSTHOG_HOST is configured");
}

const posthog = posthogKey
  ? new PostHog(posthogKey, {
      ...(posthogHost ? { host: posthogHost } : {}),
      enableExceptionAutocapture: true
    })
  : null;

export default posthog;
