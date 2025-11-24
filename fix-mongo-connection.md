# MongoDB Connection Fix Guide

## Issue Identified
Your local `.env` file has an incorrect MongoDB password. The connection string format is correct, but authentication is failing.

## Current Connection String (masked)
```
mongodb+srv://aniketkurkute96_db_user:Aniket1996@cluster0.vrhhq25.mongodb.net/taskflow?retryWrites=true&w=majority&appName=Cluster0
```

## How to Fix

### Option 1: Get the Correct Connection String from MongoDB Atlas

1. Go to [MongoDB Atlas](https://cloud.mongodb.com/)
2. Log in to your account
3. Navigate to your cluster (Cluster0)
4. Click **"Connect"** button
5. Choose **"Connect your application"**
6. Copy the connection string (it will look like):
   ```
   mongodb+srv://<username>:<password>@cluster0.vrhhq25.mongodb.net/taskflow?retryWrites=true&w=majority
   ```
7. Replace `<username>` and `<password>` with your actual credentials
8. If your password contains special characters, URL encode them:
   - `@` → `%40`
   - `#` → `%23`
   - `%` → `%25`
   - `&` → `%26`
   - `+` → `%2B`
   - `=` → `%3D`

### Option 2: Reset MongoDB User Password

1. Go to MongoDB Atlas → Database Access
2. Find user: `aniketkurkute96_db_user`
3. Click **"Edit"** or **"Reset Password"**
4. Set a new password (preferably without special characters)
5. Copy the new connection string
6. Update your local `.env` file

### Option 3: Use the Production Connection String (Temporary)

If you have access to the production server's `.env` file, you can temporarily copy that `DATABASE_URL` to your local `.env` for testing.

## Update Your Local .env File

1. Open `backend/.env`
2. Find the line: `DATABASE_URL=...`
3. Replace it with the correct connection string from MongoDB Atlas
4. Save the file
5. Run the test again: `node test-mongo-connection.js`

## Verify the Fix

After updating your `.env` file, run:
```bash
node test-mongo-connection.js
```

You should see:
```
✅ SUCCESS! Connected to MongoDB via Prisma
✅ Task count query successful: X tasks
```

## Important Notes

- **Never commit your `.env` file to git** (it's already in `.gitignore`)
- **Use different passwords for local and production** (best practice)
- **If password has special characters, URL encode them** in the connection string

