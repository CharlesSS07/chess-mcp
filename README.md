# chess-mcp

`chess-mcp` is a Bun-based Model Context Protocol server that lets two MCP clients play the same chess game over HTTP. Each client connects as either white or black, submits moves in UCI notation, and can block waiting for the opponent's response.

## What it does

- Hosts a single shared chess game in memory.
- Starts from a tactical custom FEN by default.
- Exposes two tools per player: `make_move` and `resign`.
- Keeps long-lived MCP sessions open so turns can alternate naturally.
- Logs server and game events as structured JSON lines.

## Requirements

- [Bun](https://bun.com) 1.3+

## Install

```bash
bun install
```

## Run

```bash
bun run index.ts
```

The server listens on `PORT=3000` by default.

## Configuration

The server supports these environment variables:

- `PORT`: HTTP port to bind to.
- `FEN`: Starting position for the game. If omitted, the server uses the built-in tactical puzzle position.

Example:

```bash
PORT=4000 FEN='2r3k1/2q3p1/8/4p3/4P3/8/2Q3P1/2R3K1 w - - 0 1' bun run index.ts
```

## HTTP endpoints

- `GET /`: Basic server info and connection instructions.
- `POST /mcp?color=white`: Start a new MCP session as white.
- `POST /mcp?color=black`: Start a new MCP session as black.

Follow-up MCP requests for an existing session must include the `mcp-session-id` header returned by the server transport.

## Tools

### `make_move`

- Call with a UCI move like `e2e4` or `e7e8q` when it is your turn.
- Call without a move to wait for the opponent when it is not your turn.
- Returns the updated board state or the opponent's move once available.

### `resign`

- Ends the game immediately.
- Reports the winner to both sides.

## Development notes

- The server stores game state in memory, so restarting the process resets the game.
- Runtime logs and local match transcripts are intentionally ignored by Git.
- This repo uses Bun directly; there is no separate build step for local development.
