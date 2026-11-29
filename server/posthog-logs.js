import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchLogRecordProcessor, LoggerProvider } from "@opentelemetry/sdk-logs";

const posthogKey = process.env.POSTHOG_PROJECT_TOKEN;
const posthogHost = process.env.POSTHOG_HOST?.replace(/\/$/, "");

const provider = posthogKey && posthogHost
  ? new LoggerProvider({
      resource: resourceFromAttributes({ "service.name": "gist-up-api" }),
      processors: [
        new BatchLogRecordProcessor(
          new OTLPLogExporter({
            url: `${posthogHost}/i/v1/logs`,
            headers: { Authorization: `Bearer ${posthogKey}` }
          })
        )
      ]
    })
  : null;

export const posthogLog = provider?.getLogger("gist-up-posthog") ?? null;

let shutdownPromise;
export function shutdownPosthogLogs() {
  if (!provider) return Promise.resolve();
  shutdownPromise ??= provider.shutdown().catch(() => {});
  return shutdownPromise;
}
