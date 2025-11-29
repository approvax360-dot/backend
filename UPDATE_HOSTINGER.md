# Update Backend on Hostinger VPS

## Step 1: Find the correct backend directory
```bash
# Check if backend exists in /var/www
ls -la /var/www/

# Or find the backend directory
find /var/www -name "backend" -type d
```

## Step 2: Navigate to the backend directory
```bash
cd /var/www/backend
```

## Step 3: Check current status
```bash
# Check git status
git status

# Check current branch
git branch

# Check remote URL
git remote -v
```

## Step 4: Pull latest changes
```bash
# Pull from GitHub
git pull origin main
```

## Step 5: Install dependencies
```bash
npm install
```

## Step 6: Regenerate Prisma client
```bash
npx prisma generate
```

## Step 7: Build the application
```bash
npm run build
```

## Step 8: Restart PM2 process
```bash
# Restart the application
pm2 restart approvax360-backend

# Check status
pm2 status

# View logs to verify it's working
pm2 logs approvax360-backend --lines 30
```

## Step 9: Update PM2 (if needed)
```bash
# Update PM2 to latest version
pm2 update
```

## Troubleshooting

If you get "not a git repository" error:
```bash
# Check if .git directory exists
ls -la /var/www/backend/.git

# If it doesn't exist, you may need to clone the repo or initialize it
```

If the directory structure is different:
```bash
# Find where the backend code actually is
find /var/www -name "package.json" -type f | grep -E "(backend|approvax)"
```

