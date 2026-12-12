// Force load .env file (PM2 might not inject env vars at module load time)
import dotenv from 'dotenv';
import path from 'path';

// Try multiple possible .env locations
const envPaths = [
  path.resolve(__dirname, '../../.env'), // From dist/utils/
  path.resolve(process.cwd(), '.env'),   // From project root
  '/var/www/backend/.env',                // Absolute VPS path
];

let envLoaded = false;
for (const envPath of envPaths) {
  try {
    const fs = require('fs');
    if (fs.existsSync(envPath)) {
      const result = dotenv.config({ path: envPath, override: true });
      if (!result.error) {
        console.log(`✅ Loaded .env from: ${envPath}`);
        envLoaded = true;
        break;
      } else {
        console.warn(`⚠️  Failed to load .env from ${envPath}: ${result.error?.message || 'Unknown error'}`);
      }
    } else {
      console.warn(`⚠️  .env file not found at: ${envPath}`);
    }
  } catch (err: any) {
    console.warn(`⚠️  Error checking/loading .env from ${envPath}: ${err.message}`);
  }
}

// Debug: Check if CLOUDINARY_URL is loaded
if (process.env.CLOUDINARY_URL) {
  console.log(`✅ CLOUDINARY_URL found: ${process.env.CLOUDINARY_URL.substring(0, 30)}...`);
} else {
  console.warn(`⚠️  CLOUDINARY_URL not found after loading .env. process.cwd(): ${process.cwd()}, __dirname: ${__dirname}`);
  console.warn(`⚠️  Tried paths: ${envPaths.join(', ')}`);
}

import { v2 as cloudinary } from 'cloudinary';
import { Readable } from 'stream';
import fs from 'fs/promises';

// Configure Cloudinary
// Support both CLOUDINARY_URL and separate environment variables
if (process.env.CLOUDINARY_URL) {
  // Use CLOUDINARY_URL if provided (format: cloudinary://api_key:api_secret@cloud_name)
  let url = process.env.CLOUDINARY_URL.trim();
  // Remove angle brackets if present (sometimes added by editors for display)
  url = url.replace(/^<|>$/g, '');
  
  const match = url.match(/cloudinary:\/\/([^:<>]+):([^@<>]+)@([^<>]+)/);
  if (match) {
    const [, apiKey, apiSecret, cloudName] = match;
    cloudinary.config({
      cloud_name: cloudName.trim(),
      api_key: apiKey.trim(),
      api_secret: apiSecret.trim(),
    });
    console.log('✅ Cloudinary configured from CLOUDINARY_URL');
  } else {
    console.warn('⚠️  Invalid CLOUDINARY_URL format. Expected: cloudinary://api_key:api_secret@cloud_name');
    console.warn(`   Got: ${url.substring(0, 50)}...`);
  }
} else if (process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET) {
  // Use separate environment variables
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
  });
  console.log('✅ Cloudinary configured from separate environment variables');
} else {
  console.warn('⚠️  Cloudinary credentials not found in environment variables. File uploads will fail.');
  console.warn('   Please set either CLOUDINARY_URL or CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET');
}

const FOLDER_NAME = 'Regular data'; // Cloudinary folder name

/** Unique public_id so same-name Excel/PDFs never collide (overwrite:false). */
function uniquePublicId(filename: string): string {
  const sanitized = filename
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/\.[^/.]+$/, '');
  const base = (sanitized || 'file').slice(0, 80);
  const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  return `${base}_${suffix}`;
}

function withRawExtension(
  url: string,
  resourceType: string,
  fileExtension: string,
): string {
  if (resourceType !== 'raw' || !fileExtension) return url;
  if (url.endsWith(`.${fileExtension}`)) return url;
  return `${url}.${fileExtension}`;
}

function isAlreadyExistsError(error: any): boolean {
  const msg = String(error?.message || error || '').toLowerCase();
  return (
    msg.includes('already exists') ||
    msg.includes('resource already exists') ||
    error?.http_code === 409
  );
}

/**
 * Upload a file from local filesystem to Cloudinary
 * Preserves original file format
 */
export async function uploadFileToCloudinary(
  localFilePath: string,
  publicId?: string
): Promise<{ url: string; public_id: string; secure_url: string }> {
  try {
    // Ensure file exists
    await fs.access(localFilePath);

    // Extract file extension to determine resource type.
    // PDFs are uploaded as `image` in Cloudinary so browser PDF viewers can render them reliably.
    const fileExtension = localFilePath.split('.').pop()?.toLowerCase() || '';
    const imageExtensions = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'bmp', 'ico'];
    const viewableDocumentExtensions = ['pdf'];
    const isImage = imageExtensions.includes(fileExtension);
    const isViewableDocument = viewableDocumentExtensions.includes(fileExtension);
    const resourceType = (isImage || isViewableDocument) ? 'image' : 'raw';

    const basename = path.basename(localFilePath);
    const uploadOptions: any = {
      folder: FOLDER_NAME,
      resource_type: resourceType,
      // Always unique — fixed public_id + overwrite:false caused 5th/same-name Excel failures.
      public_id: uniquePublicId(publicId || basename),
      overwrite: false,
      use_filename: false,
      unique_filename: false,
    };

    // For raw files, preserve the format
    if (resourceType === 'raw' && fileExtension) {
      uploadOptions.format = fileExtension;
    }

    const result = await cloudinary.uploader.upload(localFilePath, uploadOptions);

    return {
      url: withRawExtension(result.url, resourceType, fileExtension),
      public_id: result.public_id,
      secure_url: withRawExtension(result.secure_url, resourceType, fileExtension),
    };
  } catch (error: any) {
    console.error('Cloudinary upload error:', error);
    throw new Error(`Failed to upload to Cloudinary: ${error.message}`);
  }
}

/**
 * Upload a file buffer to Cloudinary using stream method
 * Preserves original file format. Retries once if Cloudinary reports a name clash.
 */
export async function uploadBufferToCloudinary(
  buffer: Buffer,
  filename: string,
  mimeType?: string
): Promise<{ url: string; public_id: string; secure_url: string }> {
  const attempt = (publicId: string) =>
    new Promise<{ url: string; public_id: string; secure_url: string }>((resolve, reject) => {
      try {
        const fileExtension = filename.split('.').pop()?.toLowerCase() || '';
        const isImage = mimeType?.startsWith('image/') || false;
        const isPdf =
          mimeType === 'application/pdf' ||
          fileExtension === 'pdf';
        const resourceType = (isImage || isPdf) ? 'image' : 'raw';

        const uploadStream = cloudinary.uploader.upload_stream(
          {
            folder: FOLDER_NAME,
            resource_type: resourceType,
            public_id: publicId,
            ...(isPdf && resourceType === 'image' ? { format: 'pdf' } : {}),
            ...(resourceType === 'raw' && fileExtension ? { format: fileExtension } : {}),
            use_filename: false,
            unique_filename: false,
            overwrite: false,
          },
          (error: any, result: any) => {
            if (error) {
              console.error('Cloudinary upload error:', error);
              reject(error);
            } else if (result) {
              resolve({
                url: withRawExtension(result.url, resourceType, fileExtension),
                public_id: result.public_id,
                secure_url: withRawExtension(result.secure_url, resourceType, fileExtension),
              });
            } else {
              reject(new Error('Upload failed: No result returned'));
            }
          },
        );

        const readable = new Readable();
        readable.push(buffer);
        readable.push(null);
        readable.pipe(uploadStream);

        readable.on('error', (err) => {
          reject(new Error(`Stream error: ${err.message}`));
        });

        uploadStream.on('error', (err) => {
          reject(new Error(`Upload stream error: ${err.message}`));
        });
      } catch (err: any) {
        reject(new Error(`Failed to prepare upload: ${err.message}`));
      }
    });

  try {
    return await attempt(uniquePublicId(filename));
  } catch (first: any) {
    if (!isAlreadyExistsError(first)) {
      throw new Error(`Failed to upload to Cloudinary: ${first?.message || first}`);
    }
    // Extremely rare race — retry with a fresh id.
    try {
      return await attempt(uniquePublicId(`retry_${filename}`));
    } catch (second: any) {
      throw new Error(`Failed to upload to Cloudinary: ${second?.message || second}`);
    }
  }
}

/**
 * Delete a file from Cloudinary
 */
export async function deleteFileFromCloudinary(publicId: string): Promise<void> {
  try {
    const imageResult = await cloudinary.uploader.destroy(publicId, { resource_type: 'image' });
    if (imageResult.result === 'not found') {
      await cloudinary.uploader.destroy(publicId, { resource_type: 'raw' });
    }
  } catch (error: any) {
    try {
      await cloudinary.uploader.destroy(publicId, { resource_type: 'raw' });
    } catch (rawError: any) {
      console.error('Cloudinary delete error:', rawError);
      throw new Error(`Failed to delete from Cloudinary: ${rawError.message}`);
    }
  }
}

/**
 * Extract public_id from Cloudinary URL
 */
export function extractPublicIdFromUrl(url: string): string | null {
  try {
    const withoutQuery = url.split('?')[0];
    const versionMatch = withoutQuery.match(/\/v\d+\/(.+)$/);
    if (!versionMatch) return null;

    let publicId = decodeURIComponent(versionMatch[1]);
    publicId = publicId.replace(/\.[^/.]+$/, '');
    return publicId;
  } catch {
    return null;
  }
}

