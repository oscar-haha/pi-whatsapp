import { Command } from "./commands.js";

export interface RouteEntry {
  commandType: Command["type"];
  pattern: string | RegExp;
  action: string;
  priority?: number;
}

export type RouteConfig = RouteEntry[];

export interface CommandHandlerContext {
  jid: string;
  whitelistName: string;
  sock: any;
  sessionManager: any;
  settings: any;
  echoTracker: any;
}

export type CommandHandler = (
  cmd: Command,
  ctx: CommandHandlerContext
) => Promise<string | void>;

export class CommandRouter {
  private config: RouteConfig;
  private handlers: Record<string, CommandHandler>;

  constructor(config: RouteConfig, handlers: Record<string, CommandHandler>) {
    // Sort config by priority (higher priority first), default to 0
    this.config = [...config].sort((a, b) => (b.priority || 0) - (a.priority || 0));
    this.handlers = handlers;
  }

  public async dispatch(cmd: Command, ctx: CommandHandlerContext): Promise<string | void> {
    for (const route of this.config) {
      if (route.commandType === cmd.type) {
        const argStr = cmd.args.join(" ");
        let isMatch = false;

        if (typeof route.pattern === "string") {
          isMatch = argStr === route.pattern;
        } else if (route.pattern instanceof RegExp) {
          isMatch = route.pattern.test(argStr);
        }

        if (isMatch) {
          const handler = this.handlers[route.action];
          if (handler) {
            return await handler(cmd, ctx);
          } else {
            console.warn(`No handler found for action: ${route.action}`);
          }
        }
      }
    }
  }
}
