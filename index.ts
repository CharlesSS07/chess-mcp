import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Chess } from "chess.js";
import { z } from "zod";

// --- Configuration ---
// Each side: K, Q, R, 2P. Open c-file with queens and rooks facing off.
// Tactical tension forces quick decisive results (~10-20 moves).
const STARTING_FEN =
  process.env.FEN || "2r3k1/2q3p1/8/4p3/4P3/8/2Q3P1/2R3K1 w - - 0 1";

// --- Game state (singleton) ---

interface PendingMove {
  resolve: (text: string) => void;
}

const game = {
  chess: new Chess(STARTING_FEN),
  status: "active" as "active" | "finished",
  result: null as string | null,
  pending: { w: null as PendingMove | null, b: null as PendingMove | null },
  gameNumber: 1,
};

// --- Helpers ---

function colorName(c: "w" | "b"): string {
  return c === "w" ? "white" : "black";
}

function opponent(c: "w" | "b"): "w" | "b" {
  return c === "w" ? "b" : "w";
}

function log(event: string, data: Record<string, unknown> = {}): void {
  console.log(
    JSON.stringify({ ts: new Date().toISOString(), event, ...data }),
  );
}

function boardText(): string {
  return game.chess.ascii() + "\nFEN: " + game.chess.fen();
}

function legalMovesUCI(): string[] {
  return game.chess
    .moves({ verbose: true })
    .map((m) => m.from + m.to + (m.promotion || ""));
}

function materialCount(): string {
  const board = game.chess.fen().split(" ")[0];
  const val: Record<string, number> = { q: 9, r: 5, b: 3, n: 3, p: 1 };
  let white = 0,
    black = 0;
  for (const ch of board) {
    const lower = ch.toLowerCase();
    if (val[lower]) {
      if (ch === ch.toUpperCase()) white += val[lower];
      else black += val[lower];
    }
  }
  const diff = white - black;
  if (diff > 0) return `Material: White +${diff}`;
  if (diff < 0) return `Material: Black +${Math.abs(diff)}`;
  return "Material: Even";
}

function checkGameOver(): void {
  if (!game.chess.isGameOver()) return;
  game.status = "finished";
  if (game.chess.isCheckmate()) {
    const loser = game.chess.turn();
    game.result = `${colorName(opponent(loser))} wins by checkmate`;
  } else if (game.chess.isStalemate()) {
    game.result = "draw by stalemate";
  } else if (game.chess.isThreefoldRepetition()) {
    game.result = "draw by threefold repetition";
  } else if (game.chess.isInsufficientMaterial()) {
    game.result = "draw by insufficient material";
  } else if (game.chess.isDrawByFiftyMoves()) {
    game.result = "draw by fifty-move rule";
  } else {
    game.result = "draw";
  }
}

function resetGame(): void {
  game.chess = new Chess(STARTING_FEN);
  game.status = "active";
  game.result = null;
  game.gameNumber += 1;
  log("game.reset", { gameNumber: game.gameNumber, fen: STARTING_FEN });
}

function stateText(): string {
  const lines = [
    boardText(),
    "",
    materialCount(),
    `Turn: ${colorName(game.chess.turn())}`,
    `Move: ${game.chess.moveNumber()}`,
  ];
  const history = game.chess.history();
  if (history.length > 0) {
    lines.push(`History: ${history.join(" ")}`);
  }
  if (game.status === "finished") {
    lines.push("", `Game over: ${game.result}`);
  } else {
    lines.push("", `Legal moves: ${legalMovesUCI().join(", ")}`);
    if (game.chess.inCheck()) lines.push("** CHECK **");
  }
  return lines.join("\n");
}

// Resolve any stale pending promise for a color (handles reconnection)
function cancelPending(color: "w" | "b"): void {
  if (game.pending[color]) {
    game.pending[color]!.resolve(
      "Session replaced. This request is stale. Reconnect and try again.",
    );
    game.pending[color] = null;
  }
}

// --- Register tools on an MCP server instance ---

function registerTools(mcp: McpServer, color: "w" | "b") {
  const me = colorName(color);

  mcp.registerTool(
    "make_move",
    {
      description: [
        `Make a chess move in UCI notation (e.g. 'e2e4', 'e7e8q' for promotion).`,
        `You are playing as ${me}.`,
        ``,
        `- Call WITH a move when it is your turn. Your call will block until the opponent responds, then return their move.`,
        `- Call WITHOUT a move to wait for the opponent's move (use this when it is not your turn).`,
        ``,
        `Current position:`,
        stateText(),
      ].join("\n"),
      inputSchema: {
        move: z
          .string()
          .optional()
          .describe(
            "Your move in UCI notation (e.g. 'e2e4'). Omit to wait for opponent's move.",
          ),
      },
    },
    async ({ move }) => {
      // Game already over
      if (game.status === "finished") {
        return {
          content: [
            {
              type: "text" as const,
              text: `Game over: ${game.result}\n\n${boardText()}`,
            },
          ],
        };
      }

      // --- Move provided: play it then wait for opponent ---
      if (move) {
        if (game.chess.turn() !== color) {
          return {
            content: [
              {
                type: "text" as const,
                text: "It is not your turn. Call without a move to wait for the opponent.",
              },
            ],
            isError: true,
          };
        }

        // Parse UCI
        const from = move.slice(0, 2);
        const to = move.slice(2, 4);
        const promotion = move.length > 4 ? move[4] : undefined;
        const moveObj: { from: string; to: string; promotion?: string } = {
          from,
          to,
        };
        if (promotion) moveObj.promotion = promotion;

        let result;
        try {
          result = game.chess.move(moveObj);
        } catch {
          log("game.invalid_move", { color: me, move });
          return {
            content: [
              {
                type: "text" as const,
                text: `Invalid move: "${move}"\n\nLegal moves: ${legalMovesUCI().join(", ")}`,
              },
            ],
            isError: true,
          };
        }

        const uci = from + to + (promotion || "");
        log("game.move", {
          color: me,
          san: result.san,
          uci,
          moveNum: game.chess.moveNumber(),
          fen: game.chess.fen(),
        });

        checkGameOver();
        const opp = opponent(color);

        // Game over after this move — notify opponent, reset, and return
        if (game.status === "finished") {
          log("game.over", {
            gameNumber: game.gameNumber,
            result: game.result,
            totalMoves: game.chess.history().length,
            pgn: game.chess.pgn(),
          });
          const finalStateText = stateText();
          const finalResult = game.result!;
          if (game.pending[opp]) {
            game.pending[opp]!.resolve(
              `Opponent played: ${uci} (${result.san})\n\n${finalStateText}\n\nGame ${game.gameNumber} over: ${finalResult}\nBoard has been reset — new game starting!`,
            );
            game.pending[opp] = null;
          }
          resetGame();
          return {
            content: [
              {
                type: "text" as const,
                text: `You played: ${uci} (${result.san})\n\n${finalStateText}\n\nGame over: ${finalResult}\nBoard has been reset — new game starting!`,
              },
            ],
          };
        }

        // Notify waiting opponent
        if (game.pending[opp]) {
          game.pending[opp]!.resolve(
            `Opponent played: ${uci} (${result.san})\n\n${stateText()}`,
          );
          game.pending[opp] = null;
        }

        // Block until opponent responds
        cancelPending(color);
        const responseText = await new Promise<string>((resolve) => {
          game.pending[color] = { resolve };
        });

        return { content: [{ type: "text" as const, text: responseText }] };
      }

      // --- No move: wait or show current state ---
      if (game.chess.turn() === color) {
        // It's your turn — return state so agent can decide
        return {
          content: [
            { type: "text" as const, text: `It is your turn.\n\n${stateText()}` },
          ],
        };
      }

      // Not your turn — block until opponent moves
      cancelPending(color);
      const responseText = await new Promise<string>((resolve) => {
        game.pending[color] = { resolve };
      });

      return { content: [{ type: "text" as const, text: responseText }] };
    },
  );

  mcp.registerTool(
    "resign",
    {
      description: `Resign the game. You are playing as ${me}.`,
      inputSchema: {},
    },
    async () => {
      if (game.status === "finished") {
        return {
          content: [
            {
              type: "text" as const,
              text: `Game is already over: ${game.result}`,
            },
          ],
        };
      }

      game.status = "finished";
      const winner = colorName(opponent(color));
      game.result = `${winner} wins by resignation`;

      const opp = opponent(color);
      const finalResult = game.result;
      if (game.pending[opp]) {
        game.pending[opp]!.resolve(
          `Opponent resigned. ${finalResult}\nBoard has been reset — new game starting!`,
        );
        game.pending[opp] = null;
      }

      log("game.over", {
        result: finalResult,
        reason: "resignation",
        totalMoves: game.chess.history().length,
        pgn: game.chess.pgn(),
      });
      resetGame();
      return {
        content: [
          {
            type: "text" as const,
            text: `You resigned. ${finalResult}\nBoard has been reset — new game starting!`,
          },
        ],
      };
    },
  );
}

// --- Session management ---

const sessions = new Map<
  string,
  { transport: WebStandardStreamableHTTPServerTransport; color: "w" | "b" }
>();

async function createSession(color: "w" | "b") {
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: () => crypto.randomUUID(),
    onsessioninitialized: (sessionId) => {
      sessions.set(sessionId, { transport, color });
      log("session.connected", { sessionId, color: colorName(color) });
    },
    onsessionclosed: (sessionId) => {
      sessions.delete(sessionId);
      log("session.disconnected", {
        sessionId,
        color: colorName(color),
        fen: game.chess.fen(),
        totalMoves: game.chess.history().length,
      });
      // Unblock the opponent so their process doesn't hang forever
      if (game.status === "active") {
        const opp = opponent(color);
        if (game.pending[opp]) {
          game.pending[opp]!.resolve(
            `Opponent disconnected.\n\n${stateText()}`,
          );
          game.pending[opp] = null;
        }
      }
    },
  });

  const mcp = new McpServer({ name: "chess-mcp", version: "2.0.0" });
  registerTools(mcp, color);
  await mcp.connect(transport);
  return transport;
}

// --- HTTP server ---

const PORT = Number(process.env.PORT) || 3000;

Bun.serve({
  port: PORT,
  idleTimeout: 0, // disable — make_move blocks indefinitely until opponent responds
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);

    if (url.pathname !== "/mcp") {
      if (url.pathname === "/") {
        return new Response(
          [
            "Chess MCP Server v2",
            "",
            `Position: ${STARTING_FEN}`,
            "",
            "POST /mcp?color=white   — connect as white",
            "POST /mcp?color=black   — connect as black",
            "",
            "Tools: make_move, resign",
          ].join("\n"),
          { headers: { "content-type": "text/plain" } },
        );
      }
      return new Response("Not found", { status: 404 });
    }

    // Route to existing session
    const sessionId = req.headers.get("mcp-session-id");
    if (sessionId) {
      const entry = sessions.get(sessionId);
      if (!entry) return new Response("Session not found", { status: 404 });
      return entry.transport.handleRequest(req);
    }

    // New session
    if (req.method === "POST") {
      const colorParam = url.searchParams.get("color");
      if (colorParam !== "white" && colorParam !== "black") {
        return new Response(
          "Use ?color=white or ?color=black",
          { status: 400 },
        );
      }
      const color: "w" | "b" = colorParam === "white" ? "w" : "b";
      const transport = await createSession(color);
      return transport.handleRequest(req);
    }

    return new Response("Missing session ID", { status: 400 });
  },
});

log("server.started", { port: PORT, fen: STARTING_FEN });

// Log final game state on shutdown so data is never lost
function logShutdown() {
  log("server.shutdown", {
    status: game.status,
    result: game.result,
    fen: game.chess.fen(),
    totalMoves: game.chess.history().length,
    pgn: game.chess.pgn(),
  });
}
process.on("SIGINT", () => { logShutdown(); process.exit(0); });
process.on("SIGTERM", () => { logShutdown(); process.exit(0); });
