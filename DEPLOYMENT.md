# Hostinger VPS Deployment Guide

This guide will help you deploy the ApprovaX360 backend to your Hostinger VPS.

## Prerequisites

1. SSH access to your Hostinger VPS
2. Node.js (v18 or higher) installed on the VPS
3. MongoDB connection string (production database)
4. Git installed on the VPS
5. PM2 installed globally (`npm install -g pm2`)

## Step 1: Connect to Your VPS

```bash
ssh your-username@your-vps-ip
```

## Step 2: Install Node.js (if not already installed)

```bash
# Using NodeSource repository (recommended)
curl -fsSL https://deb.nodesource.com/setup_18.x | sudo -E bash -
sudo apt-get install -y nodejs

# Verify installation
node --version
npm --version
```

## Step 3: Install PM2 Globally

```bash
sudo npm install -g pm2
```

## Step 4: Clone the Repository

```bash
# Navigate to your preferred directory (e.g., /var/www or ~/apps)
cd /var/www  # or your preferred location

# Clone the repository
git clone https://github.com/approvax360-dot/backend.git approvax360-backend
cd approvax360-backend
```

## Step 5: Install Dependencies

```bash
npm install
```

## Step 6: Set Up Environment Variables

```bash
# Create .env file
nano .env
```

Add the following environment variables (replace with your actual values):

```env
# Server Configuration
PORT=3001
NODE_ENV=production

# Database
DATABASE_URL="mongodb+srv://username:password@cluster.mongodb.net/database?retryWrites=true&w=majority"

# JWT Secret (generate a strong random string)
JWT_SECRET=your-super-secret-jwt-key-change-this

# CORS Origins (add your frontend URL)
CORS_ORIGIN=https://your-frontend-domain.vercel.app

# File Upload (if using local storage)
UPLOAD_DIR=./uploads
MAX_FILE_SIZE=10485760

# Other environment variables as needed
```

Save and exit (Ctrl+X, then Y, then Enter).

## Step 7: Generate Prisma Client

```bash
npx prisma generate
```

## Step 8: Run Database Migrations

```bash
# If you need to run migrations
npx prisma migrate deploy
```

## Step 9: Build the Application

```bash
npm run build
```

This will:
- Generate Prisma client
- Compile TypeScript to JavaScript in the `dist` folder

## Step 10: Create Logs Directory

```bash
mkdir -p logs
```

## Step 11: Start with PM2

```bash
# Start the application
pm2 start ecosystem.config.js

# Save PM2 configuration to start on system reboot
pm2 save
pm2 startup
```

Follow the instructions from `pm2 startup` to enable auto-start on reboot.

## Step 12: Configure Firewall (if needed)

```bash
# Allow port 3001 (or your chosen port)
sudo ufw allow 3001/tcp
sudo ufw reload
```

## Step 13: Set Up Nginx Reverse Proxy (Recommended)

Create an Nginx configuration file:

```bash
sudo nano /etc/nginx/sites-available/approvax360-backend
```

Add the following configuration:

```nginx
server {
    listen 80;
    server_name your-domain.com api.your-domain.com;

    # Required for task attachments (app allows up to 2MB per file).
    # Default nginx is 1m — uploads ~1MB+ fail BEFORE Node, and the browser
    # often shows a misleading CORS error (proxy 413 has no CORS headers).
    client_max_body_size 10m;

    location / {
        proxy_pass http://localhost:3001;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_cache_bypass $http_upgrade;
        proxy_request_buffering off;
        proxy_read_timeout 120s;
        proxy_send_timeout 120s;
        
        # WebSocket support for Socket.IO
        proxy_set_header Connection "upgrade";
    }
}
```

**Coolify / Traefik / Caddy:** set the equivalent body-size limit to **at least 10MB** on `api-testing` and prod API (e.g. Traefik `buffering.maxRequestBodyBytes`, or Caddy does not default to 1MB — nginx/Coolify proxy often does).

Enable the site:

```bash
sudo ln -s /etc/nginx/sites-available/approvax360-backend /etc/nginx/sites-enabled/
sudo nginx -t
sudo systemctl reload nginx
```

## Step 14: Set Up SSL with Let's Encrypt (Optional but Recommended)

```bash
sudo apt install certbot python3-certbot-nginx
sudo certbot --nginx -d your-domain.com -d api.your-domain.com
```

## Useful PM2 Commands

```bash
# View application status
pm2 status

# View logs
pm2 logs approvax360-backend

# Restart application
pm2 restart approvax360-backend

# Stop application
pm2 stop approvax360-backend

# View application info
pm2 info approvax360-backend

# Monitor resources
pm2 monit
```

## Updating the Application

When you need to update the application:

```bash
cd /var/www/approvax360-backend  # or your installation path
git pull origin main
npm install
npm run build
pm2 restart approvax360-backend
```

## Troubleshooting

### Check if the application is running
```bash
pm2 status
pm2 logs approvax360-backend
```

### Check if the port is in use
```bash
sudo netstat -tulpn | grep 3001
```

### Check Nginx status
```bash
sudo systemctl status nginx
sudo nginx -t
```

### View application errors
```bash
pm2 logs approvax360-backend --err
tail -f logs/pm2-error.log
```

## Environment Variables Checklist

Make sure you have set:
- ✅ `DATABASE_URL` - MongoDB connection string
- ✅ `JWT_SECRET` - Strong random string for JWT tokens
- ✅ `PORT` - Server port (default: 3001)
- ✅ `NODE_ENV` - Set to `production`
- ✅ `CORS_ORIGIN` - Your frontend URL
- ✅ Any other required environment variables

## Security Recommendations

1. **Firewall**: Only expose necessary ports (80, 443, 22)
2. **SSL**: Always use HTTPS in production
3. **Environment Variables**: Never commit `.env` file to Git
4. **JWT Secret**: Use a strong, random secret key
5. **Database**: Use MongoDB Atlas with IP whitelisting
6. **Updates**: Keep Node.js and dependencies updated
7. **Monitoring**: Set up PM2 monitoring and alerts

## Support

If you encounter issues:
1. Check PM2 logs: `pm2 logs approvax360-backend`
2. Check application logs in `logs/` directory
3. Verify environment variables are set correctly
4. Ensure MongoDB connection is working
5. Check firewall and port configurations

