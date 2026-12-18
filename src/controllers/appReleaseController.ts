import fs from 'fs';
import path from 'path';
import { Response } from 'express';
import multer from 'multer';
import { AuthRequest } from '../middleware/auth';
import {
  APP_RELEASE_DIR,
  getAppReleases,
  getStoredRelease,
  isAppPlatform,
  releaseFilePath,
  saveAppRelease,
  type AppPlatform,
} from '../services/appReleases';

const ANDROID_EXT = new Set(['.apk']);
const IOS_EXT = new Set(['.ipa']);

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    fs.mkdirSync(APP_RELEASE_DIR, { recursive: true });
    cb(null, APP_RELEASE_DIR);
  },
  filename: (req, file, cb) => {
    const platform = String(req.params.platform || 'app');
    const ext = path.extname(file.originalname).toLowerCase() || (platform === 'ios' ? '.ipa' : '.apk');
    cb(null, `${platform}-${Date.now()}${ext}`);
  },
});

export const appReleaseUpload = multer({
  storage,
  limits: { fileSize: 200 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const platform = String(req.params.platform || '');
    const ext = path.extname(file.originalname).toLowerCase();
    if (platform === 'android' && ANDROID_EXT.has(ext)) {
      cb(null, true);
      return;
    }
    if (platform === 'ios' && IOS_EXT.has(ext)) {
      cb(null, true);
      return;
    }
    cb(new Error(platform === 'ios' ? 'Upload an iOS .ipa file' : 'Upload an Android .apk file'));
  },
});

function canManage(req: AuthRequest) {
  return req.user?.role === 'admin' || !!req.user?.isSuperAdmin;
}

export const listAppReleases = async (_req: AuthRequest, res: Response): Promise<void> => {
  res.json(getAppReleases());
};

export const downloadAppRelease = async (req: AuthRequest, res: Response): Promise<void> => {
  const platform = String(req.params.platform || '');
  if (!isAppPlatform(platform)) {
    res.status(400).json({ error: 'Choose android or ios' });
    return;
  }
  const row = getStoredRelease(platform);
  if (!row) {
    res.status(404).json({ error: `No ${platform} app has been uploaded yet` });
    return;
  }
  const filePath = releaseFilePath(row);
  if (!fs.existsSync(filePath)) {
    res.status(404).json({ error: 'The uploaded app file is missing. Upload it again.' });
    return;
  }
  const downloadName = row.originalName || `${platform === 'ios' ? 'ApprovaX.ipa' : 'ApprovaX.apk'}`;
  res.setHeader('Content-Type', row.mimeType || 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="${downloadName.replace(/"/g, '')}"`);
  res.sendFile(filePath);
};

export const uploadAppRelease = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!canManage(req)) {
      res.status(403).json({ error: 'Admin only' });
      return;
    }
    const platform = String(req.params.platform || '');
    if (!isAppPlatform(platform)) {
      res.status(400).json({ error: 'Choose android or ios' });
      return;
    }
    if (!req.file) {
      res.status(400).json({ error: platform === 'ios' ? 'Upload the iOS .ipa file' : 'Upload the Android .apk file' });
      return;
    }
    const version = String(req.body?.version || '').trim();
    if (!version) {
      fs.unlinkSync(req.file.path);
      res.status(400).json({ error: 'Enter the stable version number' });
      return;
    }
    const storeUrl = String(req.body?.storeUrl || '').trim();
    const saved = saveAppRelease(platform as AppPlatform, {
      platform: platform as AppPlatform,
      version,
      notes: String(req.body?.notes || '').trim(),
      fileName: req.file.filename,
      originalName: req.file.originalname,
      size: req.file.size,
      mimeType: req.file.mimetype || 'application/octet-stream',
      storeUrl: storeUrl || undefined,
      uploadedAt: new Date().toISOString(),
      uploadedBy: req.user?.userId,
    });
    res.status(201).json(saved);
  } catch (error: any) {
    if (req.file?.path && fs.existsSync(req.file.path)) {
      try { fs.unlinkSync(req.file.path); } catch { /* ignore */ }
    }
    console.error('uploadAppRelease', error);
    res.status(500).json({ error: error?.message || 'Failed to upload app' });
  }
};
