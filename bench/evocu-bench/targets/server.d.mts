export interface TargetServer {
  baseUrl: string;
  port: number;
  close(): Promise<void>;
}

export function startTargetServer(): Promise<TargetServer>;
