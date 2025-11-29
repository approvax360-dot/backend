#!/bin/bash

# VPS Deployment Script for Backend
# Run this on your Hostinger VPS after pulling latest code

set -e  # Exit on error

echo "=== Backend Deployment Script ==="
echo ""

# Colors for output
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m' # No Color

# Check if we're in the backend directory
if [ ! -f "package.json" ]; then
    echo -e "${RED}Error: package.json not found. Please run this script from the backend directory.${NC}"
    exit 1
fi

echo -e "${YELLOW}Step 1: Installing/updating dependencies...${NC}"
npm install
echo -e "${GREEN}✓ Dependencies installed${NC}"
echo ""

echo -e "${YELLOW}Step 2: Generating Prisma client...${NC}"
npx prisma generate
echo -e "${GREEN}✓ Prisma client generated${NC}"
echo ""

echo -e "${YELLOW}Step 3: Building the project...${NC}"
npm run build
echo -e "${GREEN}✓ Project built successfully${NC}"
echo ""

echo -e "${YELLOW}Step 4: Checking PM2 processes...${NC}"
if command -v pm2 &> /dev/null; then
    pm2 list
    echo ""
    
    # Try to restart approvax360-backend, fallback to all
    if pm2 list | grep -q "approvax360-backend"; then
        echo -e "${YELLOW}Step 5: Restarting approvax360-backend...${NC}"
        pm2 restart approvax360-backend
    else
        echo -e "${YELLOW}Step 5: Restarting all PM2 processes...${NC}"
        pm2 restart all
    fi
    echo -e "${GREEN}✓ Application restarted${NC}"
else
    echo -e "${RED}PM2 not found. Please restart your application manually.${NC}"
fi
echo ""

echo -e "${YELLOW}Step 6: Health check...${NC}"
sleep 2  # Wait a moment for server to start
if curl -f http://localhost:3001/health > /dev/null 2>&1; then
    echo -e "${GREEN}✓ Server is healthy!${NC}"
    curl http://localhost:3001/health
else
    echo -e "${RED}⚠ Health check failed. Check logs below.${NC}"
fi
echo ""

echo -e "${YELLOW}Step 7: Recent logs...${NC}"
if command -v pm2 &> /dev/null; then
    pm2 logs approvax360-backend --lines 20 --nostream
fi

echo ""
echo -e "${GREEN}=== Deployment Complete ===${NC}"
echo ""
echo "To monitor logs: pm2 logs approvax360-backend"
echo "To check status: pm2 status"
echo "Health endpoint: http://localhost:3001/health"

