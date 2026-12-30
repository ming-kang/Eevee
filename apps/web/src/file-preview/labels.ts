import { useLocale } from "../i18n.ts";

const labels = {
  "zh-CN": {
    failed: {
      image: "无法显示这张图片",
      video: "浏览器无法播放这个视频",
      audio: "浏览器无法播放这个音频",
      pdf: "无法预览 PDF，文件可能已损坏或受密码保护",
      word: "无法预览 Word 文档，文件可能已损坏或受密码保护",
      excel: "无法预览工作簿，文件可能已损坏或受密码保护",
      csv: "无法读取表格",
      tsv: "无法读取表格",
    },
    large: (limit: number) => `文件超过 ${limit} MiB，无法直接预览`,
    complex: "文件解压后过大或内容过于复杂，无法直接预览",
    empty: "文档没有内容",
    emptySheet: "空表格",
    sheets: "工作表",
    columns: (count: number) => `仅预览前 ${count} 列，切换到源码可查看全部内容`,
    truncated: (rows: number, columns: number) => `仅预览前 ${rows} 行、${columns} 列`,
    zoomIn: "放大",
    zoomOut: "缩小",
    actual: "原始大小",
    fit: "适应窗口",
    copyImage: "复制图片",
    goTo: "跳转到页码",
    page: (page: number) => `第 ${page} 页`,
    linkedPage: "转到链接位置",
    searchPages: "查找包含此内容的页面",
    noPages: "未找到",
    searching: "正在查找…",
  },
  en: {
    failed: {
      image: "Unable to display this image",
      video: "This browser can’t play this video",
      audio: "This browser can’t play this audio",
      pdf: "This PDF may be damaged or password-protected",
      word: "This Word document may be damaged or password-protected",
      excel: "This workbook may be damaged or password-protected",
      csv: "Unable to read this table",
      tsv: "Unable to read this table",
    },
    large: (limit: number) => `This file exceeds the ${limit} MiB preview limit`,
    complex: "This file is too large or complex to preview after decompression",
    empty: "This document is empty",
    emptySheet: "Empty sheet",
    sheets: "Worksheets",
    columns: (count: number) =>
      `Showing the first ${count} columns. Switch to source for the full text.`,
    truncated: (rows: number, columns: number) =>
      `Preview limited to ${rows} rows and ${columns} columns`,
    zoomIn: "Zoom in",
    zoomOut: "Zoom out",
    actual: "Actual size",
    fit: "Fit to window",
    copyImage: "Copy image",
    goTo: "Go to page",
    page: (page: number) => `Page ${page}`,
    linkedPage: "Go to the linked location",
    searchPages: "Find pages containing this text",
    noPages: "No matches",
    searching: "Searching…",
  },
};

export function usePreviewLabels() {
  return labels[useLocale()];
}
