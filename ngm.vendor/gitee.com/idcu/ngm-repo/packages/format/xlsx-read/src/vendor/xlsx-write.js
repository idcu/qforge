/* xlsx-write.js —— 零依赖真 .xlsx 写（OOXML 最小子集 + Zip 打包），xlsx.js 的写侧专用入口。
 * 写侧专用：只导出 build / colLetter，读侧见 xlsx.js（ESM/CJS 见 core.js、xlsx-core.mjs）。
 * 与 xlsx.js 的写侧是同一份实现，改一处必须同步另一处；不要与 xlsx.js 同时加载（都挂 global.Xlsx，后加载者覆盖）。
 * 借鉴 qforge/js/modules/office-writer.js + importers/xlsx-importer.js。 */
(function (global) {
  'use strict';
  const Zip = global.Zip;
  const XmlLite = global.XmlLite;
  const zipBuild = Zip.build;
  function xmlEscape(s){ return String(s==null?"":s).replace(/[&<>"']/g,m=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[m])); }

/* ---- XLSX 构建（inlineStr，单工作簿；结构对齐最小 OOXML，Excel/WPS 可开） ---- */
const XML_HEAD='<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
function xlsxColLetter(i){ let s=''; i+=1; while(i){ const r=(i-1)%26; s=String.fromCharCode(65+r)+s; i=Math.floor((i-1)/26); } return s; }
function xlsxSheetXml(table){
  const rowsXml=table.map((row,ri)=>{
    const rn=ri+1;
    const cells=row.map((v,ci)=>'<c r="'+xlsxColLetter(ci)+rn+'" t="inlineStr"><is><t xml:space="preserve">'+xmlEscape(String(v==null?'':v))+'</t></is></c>').join('');
    return '<row r="'+rn+'">'+cells+'</row>';
  }).join('');
  return XML_HEAD+'<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'+rowsXml+'</sheetData></worksheet>';
}
function buildXlsx(table, sheetName){
  sheetName = sheetName || 'Sheet1';
  const entries=[
    {name:'[Content_Types].xml',text:XML_HEAD+
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'+
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'+
      '<Default Extension="xml" ContentType="application/xml"/>'+
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'+
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'+
      '</Types>'},
    {name:'_rels/.rels',text:XML_HEAD+
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'+
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'+
      '</Relationships>'},
    {name:'xl/workbook.xml',text:XML_HEAD+
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'+
      '<sheets><sheet name="'+xmlEscape(sheetName)+'" sheetId="1" r:id="rId1"/></sheets></workbook>'},
    {name:'xl/_rels/workbook.xml.rels',text:XML_HEAD+
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'+
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'+
      '</Relationships>'},
    {name:'xl/worksheets/sheet1.xml',text:xlsxSheetXml(table)}
  ];
  return zipBuild(entries);
}

  global.Xlsx = { build: buildXlsx, colLetter: xlsxColLetter };
})(typeof window !== 'undefined' ? window : globalThis);
