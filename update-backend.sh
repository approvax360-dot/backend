#!/bin/bash

# ApprovaX360 Backend Update Script for Hostinger VPS
# This script updates the backend from GitHub and restarts the PM2 process
# Usage: ./update-backend.sh

set -e  # Exit on error

echo "🔄 Updating ApprovaX360 Backend..."

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

# Check if we're in a git repository
if [ ! -d .git ]; then
    echo -e "${RED}❌ Error: Not a git repository!${NC}"
    echo "Please run this script from the backend directory."
    exit 1
fi

# Check if .env file exists
if [ ! -f .env ]; then
    echo -e "${YELLOW}⚠️  Warning: .env file not found!${NC}"
    echo "Make sure your environment variables are configured."
fi

echo -e "${BLUE}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo -e "${YELLOW}Step 1/5: Pulling latest changes from GitHub...${NC}"
echo -e "${BLUE}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
git pull origin main

echo ""
echo -e "${BLUE}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo -e "${YELLOW}Step 2/5: Installing/updating dependencies...${NC}"
echo -e "${BLUE}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
npm install

echo ""
echo -e "${BLUE}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo -e "${YELLOW}Step 3/5: Regenerating Prisma client...${NC}"
echo -e "${BLUE}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
npx prisma generate

echo ""
echo -e "${BLUE}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo -e "${YELLOW}Step 4/5: Building application...${NC}"
echo -e "${BLUE}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
npm run build

echo ""
echo -e "${BLUE}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo -e "${YELLOW}Step 5/5: Restarting PM2 process...${NC}"
echo -e "${BLUE}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"

# Try to find the PM2 process (could be approvax360-backend or taskflow-backend)
PM2_PROCESS=""
if pm2 list | grep -q "approvax360-backend"; then
    PM2_PROCESS="approvax360-backend"
elif pm2 list | grep -q "taskflow-backend"; then
    PM2_PROCESS="taskflow-backend"
fi

if [ -n "$PM2_PROCESS" ]; then
    echo -e "${GREEN}Found PM2 process: ${PM2_PROCESS}${NC}"
    pm2 restart $PM2_PROCESS
    echo -e "${GREEN}✅ Application updated and restarted successfully!${NC}"
else
    echo -e "${YELLOW}⚠️  PM2 process not found. Starting new process from ecosystem.config.js...${NC}"
    pm2 start ecosystem.config.js --env production
    pm2 save
    echo -e "${GREEN}✅ Application started successfully!${NC}"
fi

echo ""
echo -e "${BLUE}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo -e "${GREEN}✨ Update completed!${NC}"
echo -e "${BLUE}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo ""

# Show PM2 status
echo -e "${YELLOW}📊 Application Status:${NC}"
pm2 status

echo ""
echo -e "${YELLOW}📋 Recent Logs (last 10 lines):${NC}"
if [ -n "$PM2_PROCESS" ]; then
    pm2 logs $PM2_PROCESS --lines 10 --nostream
else
    pm2 logs --lines 10 --nostream
fi

echo ""
echo -e "${BLUE}💡 Useful Commands:${NC}"
echo "  - View logs: pm2 logs $PM2_PROCESS (or pm2 logs)"
echo "  - View status: pm2 status"
echo "  - Monitor: pm2 monit"
echo "  - Stop: pm2 stop $PM2_PROCESS"
echo "  - Restart: pm2 restart $PM2_PROCESS"




