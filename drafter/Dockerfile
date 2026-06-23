FROM node:20-slim

# Claude Code CLI — authenticates with your Claude Pro subscription.
# No Anthropic API key is needed; it uses your existing claude.ai login.
RUN npm install -g @anthropic-ai/claude-code

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY server.js pipeline.js telegram.js discord.js ./

EXPOSE 8088

# entrypoint.sh persists the Claude login token across container rebuilds
# by syncing ~/.claude.json to/from the claude-auth Docker volume.
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh
CMD ["/entrypoint.sh"]
