FROM node:20-alpine

WORKDIR /app

# Install dependencies
COPY package.json package-lock.json ./
RUN npm ci

# Copy source code
COPY . .

# Expose port (for health checks / potential webhooks)
EXPOSE 3000

# Run the app
CMD ["npm", "run", "start"]