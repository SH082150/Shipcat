import type { ServerResponse } from "node:http";
import type { IncomingHeaders, MessagesEndpoint } from "./3-route-out/index.ts";
import type { FilteredResponse } from "./6-route-back/index.ts";

export interface GatewayInterceptInput {
  readonly endpoint: MessagesEndpoint;
  readonly search: string;
  readonly headers: IncomingHeaders;
  readonly rawBody: Buffer;
  readonly signal: AbortSignal;
}

export interface GatewayInterception {
  readonly body: Buffer;
  readonly headers: IncomingHeaders;
  handleUpstream(
    response: FilteredResponse,
    clientRes: ServerResponse,
    requestModel: string,
  ): void;
}

export interface GatewayHooks {
  interceptRequest?(input: GatewayInterceptInput): GatewayInterception | null;
}
