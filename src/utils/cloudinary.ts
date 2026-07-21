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

    const uploadOptions: any = {
      folder: FOLDER_NAME,
      resource_type: resourceType,
      overwrite: false,
      use_filename: false,
      unique_filename: true,
    };

    // Set public_id if provided
    if (publicId) {
      uploadOptions.public_id = publicId.replace(/\.[^/.]+$/, ''); // Remove extension
    }

    // For raw files, preserve the format
    if (resourceType === 'raw' && fileExtension) {
      uploadOptions.format = fileExtension;
    }

    const result = await cloudinary.uploader.upload(localFilePath, uploadOptions);

    // For raw files, ensure the URL includes the file extension
    let secureUrl = result.secure_url;
    let regularUrl = result.url;
    
    if (resourceType === 'raw' && fileExtension && !secureUrl.endsWith(`.${fileExtension}`)) {
      secureUrl = `${secureUrl}.${fileExtension}`;
      regularUrl = `${regularUrl}.${fileExtension}`;
    }

    return {
      url: regularUrl,
      public_id: result.public_id,
      secure_url: secureUrl,
    };
  } catch (error: any) {
    console.error('Cloudinary upload error:', error);
    throw new Error(`Failed to upload to Cloudinary: ${error.message}`);
  }
}

/**
 * Upload a file buffer to Cloudinary using stream method
 * Preserves original file format
 */
export async function uploadBufferToCloudinary(
  buffer: Buffer,
  filename: string,
  mimeType?: string
): Promise<{ url: string; public_id: string; secure_url: string }> {
  return new Promise((resolve, reject) => {
    try {
      // Determine resource type based on mime type and extension.
      const fileExtension = filename.split('.').pop()?.toLowerCase() || '';
      const isImage = mimeType?.startsWith('image/') || false;
      const isPdf =
        mimeType === 'application/pdf' ||
        fileExtension === 'pdf';
      const resourceType = (isImage || isPdf) ? 'image' : 'raw';
      
      // Sanitize filename for Cloudinary (remove special characters)
      const sanitizedFilename = filename
        .replace(/[^a-zA-Z0-9._-]/g, '_')
        .replace(/\s+/g, '_');
      
      // Remove extension from public_id (Cloudinary will add it back based on format)
      const publicIdWithoutExt = sanitizedFilename.replace(/\.[^/.]+$/, '');
      
      // Create upload stream with proper configuration
      const uploadStream = cloudinary.uploader.upload_stream(
        {
          folder: FOLDER_NAME,
          resource_type: resourceType,
          public_id: publicIdWithoutExt,
          ...(isPdf && resourceType === 'image' ? { format: 'pdf' } : {}),
          // For raw files, preserve the original format
          ...(resourceType === 'raw' && fileExtension ? { format: fileExtension } : {}),
          use_filename: false, // We're using our own public_id
          unique_filename: true, // Add unique suffix to avoid conflicts
          overwrite: false, // Don't overwrite existing files
        },
        (error: any, result: any) => {
          if (error) {
            console.error('Cloudinary upload error:', error);
            reject(new Error(`Failed to upload to Cloudinary: ${error.message}`));
          } else if (result) {
            // For raw files, ensure the URL includes the file extension
            let secureUrl = result.secure_url;
            let regularUrl = result.url;
            
            if (resourceType === 'raw' && fileExtension) {
              // Cloudinary should preserve the extension, but ensure it's there
              if (!secureUrl.endsWith(`.${fileExtension}`)) {
                secureUrl = `${secureUrl}.${fileExtension}`;
              }
              if (!regularUrl.endsWith(`.${fileExtension}`)) {
                regularUrl = `${regularUrl}.${fileExtension}`;
              }
            }
            
            resolve({
              url: regularUrl,
              public_id: result.public_id,
              secure_url: secureUrl,
            });
          } else {
            reject(new Error('Upload failed: No result returned'));
          }
        }
      );

      // Create readable stream from buffer and pipe to upload stream
      const readable = new Readable();
      readable.push(buffer);
      readable.push(null); // Signal end of stream
      readable.pipe(uploadStream);
      
      // Handle stream errors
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

