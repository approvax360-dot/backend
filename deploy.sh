#!/bin/bash

# ApprovaX360 Backend Deployment Script for Hostinger VPS
# Usage: ./deploy.sh

set -e  # Exit on error

echo "🚀 Starting ApprovaX360 Backend Deployment..."

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

# Check if .env file exists
if [ ! -f .env ]; then
    echo -e "${RED}❌ Error: .env file not found!${NC}"
    echo "Please create a .env file with your environment variables."
    exit 1
fi

echo -e "${YELLOW}📦 Installing dependencies...${NC}"
npm install

echo -e "${YELLOW}🔧 Generating Prisma client...${NC}"
npx prisma generate

echo -e "${YELLOW}🏗️  Building application...${NC}"
export NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=4096}"
npm run build

# Create logs directory if it doesn't exist
mkdir -p logs

echo -e "${YELLOW}🔄 Restarting PM2 process...${NC}"
if pm2 list | grep -q "approvax360-backend"; then
    pm2 restart approvax360-backend
    echo -e "${GREEN}✅ Application restarted successfully!${NC}"
else
    pm2 start ecosystem.config.js
    pm2 save
    echo -e "${GREEN}✅ Application started successfully!${NC}"
fi

echo -e "${GREEN}✨ Deployment completed!${NC}"
echo ""
echo "Useful commands:"
echo "  - View logs: pm2 logs approvax360-backend"
echo "  - View status: pm2 status"
echo "  - Monitor: pm2 monit"

