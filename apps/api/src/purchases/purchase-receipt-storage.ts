import { join } from 'node:path';
import { privateUploadStorage } from '../uploads/upload-storage';

export function receiptPath(receiptId: string): string {
  return join(process.cwd(), 'storage', 'purchase-receipts', receiptId);
}

export const receiptUploadStorage = privateUploadStorage(() => receiptPath('.incoming'));
