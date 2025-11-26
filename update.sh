#!/bin/bash

# ApprovaX360 Backend Update Script for Hostinger VPS
# Usage: ./update.sh

set -e  # Exit on error

echo "🔄 Updating ApprovaX360 Backend..."

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

# Check if we're in a git repository
if [ ! -d .git ]; then
    echo -e "${RED}❌ Error: Not a git repository!${NC}"
    echo "Please run this script from the backend directory."
    exit 1
fi

echo -e "${YELLOW}📥 Pulling latest changes from GitHub...${NC}"
git pull origin main

echo -e "${YELLOW}📦 Installing/updating dependencies...${NC}"
npm install

echo -e "${YELLOW}🔧 Regenerating Prisma client...${NC}"
npx prisma generate

echo -e "${YELLOW}🏗️  Building application...${NC}"
npm run build

echo -e "${YELLOW}🔄 Restarting PM2 process...${NC}"
if pm2 list | grep -q "approvax360-backend"; then
    pm2 restart approvax360-backend
    echo -e "${GREEN}✅ Application updated and restarted successfully!${NC}"
else
    echo -e "${YELLOW}⚠️  PM2 process not found. Starting new process...${NC}"
    pm2 start ecosystem.config.js
    pm2 save
    echo -e "${GREEN}✅ Application started successfully!${NC}"
fi

echo ""
echo -e "${GREEN}✨ Update completed!${NC}"
echo ""
echo "Application status:"
pm2 status approvax360-backend
echo ""
echo "Recent logs:"
pm2 logs approvax360-backend --lines 10 --nostream

