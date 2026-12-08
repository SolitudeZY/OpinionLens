/**
 * electron-builder afterPack 钩子：删掉 Electron 里纯 GPU/WebGL/WebGPU 相关的可选二进制。
 *
 * 背景（2026-12-09，0.8.4 瘦身）：装上 Electron 45 后 win-unpacked 有 490 MB，其中这四块
 * 只服务于硬件加速的高级渲染路径，而舆见的界面是纯 2D DOM（报告图表是 chart.umd.min.js
 * 画的 2D canvas），一次都用不到：
 *
 *   dxcompiler.dll        24.6 MB  DirectX Shader Compiler，Dawn/WebGPU(D3D12) 用
 *   vk_swiftshader.dll     5.2 MB  软件 Vulkan 实现，WebGL/Vulkan 的软件回退
 *   vulkan-1.dll           0.9 MB  Vulkan loader
 *   d3dcompiler_47.dll     4.5 MB  ANGLE(D3D11) 的着色器编译
 *
 * 实测：删掉这四个文件后打包版启动、界面渲染、截图全部正常（截图见 build_installer 的验证步骤）。
 * 代价：如果以后需要 WebGL/WebGPU（例如在应用内做 3D 或视频处理），必须把这几个文件加回来，
 * 否则相关能力会静默回退失败。
 */

const fs = require('node:fs');
const path = require('node:path');

/** 可以安全删除的 Electron 可选二进制（文件名精确匹配） */
const OPTIONAL_ELECTRON_BINARIES = [
  'dxcompiler.dll',
  'vk_swiftshader.dll',
  'vulkan-1.dll',
  'd3dcompiler_47.dll',
];

module.exports = async function afterPack(context) {
  const outDir = context.appOutDir;
  let removedMb = 0;
  const removed = [];

  for (const name of OPTIONAL_ELECTRON_BINARIES) {
    const target = path.join(outDir, name);
    try {
      const stat = fs.statSync(target);
      fs.rmSync(target, { force: true });
      removedMb += stat.size / (1024 * 1024);
      removed.push(name);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        // 删不掉不算致命：说明这一版 Electron 没有该文件，或者文件被占用
        console.warn(`[afterPack] 跳过 ${name}：${error.message}`);
      }
    }
  }

  if (removed.length) {
    console.log(
      `[afterPack] 已移除 Electron 可选 GPU 二进制 ${removed.length} 个：` +
      `${removed.join(', ')}（约 ${removedMb.toFixed(1)} MB）`
    );
  }
};
