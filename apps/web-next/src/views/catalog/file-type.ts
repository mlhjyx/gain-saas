import type { FileTypeName } from '@/assets/brand';

export function documentIcon(filename: string, mime = ''): FileTypeName {
  const extension = filename.toLowerCase().split('.').pop();
  switch (extension) {
    case 'pdf': case 'doc': case 'docx': case 'xls': case 'xlsx':
    case 'ppt': case 'pptx': case 'md': case 'txt': return extension;
    case 'dwg': case 'dxf': case 'step': case 'stp': return 'blueprint';
    case 'csv': return 'xlsx';
  }
  const type = mime.toLowerCase();
  if (type.includes('pdf')) return 'pdf';
  if (/excel|spreadsheet|csv/.test(type)) return 'xlsx';
  if (/word/.test(type)) return 'docx';
  if (/powerpoint|presentation/.test(type)) return 'pptx';
  if (/cad|dwg|dxf|step/.test(type)) return 'blueprint';
  if (type.includes('markdown')) return 'md';
  return 'txt';
}
