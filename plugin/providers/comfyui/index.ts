import { join } from 'node:path';
import type { ServicePlugin } from '../../../harness/service-plugin.js';
import { settings } from '../../comfyui/workflow.js';
import { comfyProviders } from '../../comfyui/index.js';

export default {
  id:'comfyui',
  settings:{
    key:'comfy',file:'comfyui.json',
    defaults:{port:8188,timeoutSeconds:600,baseScale:1,refineScale:1.25,refineDenoise:0.3,upscale:1.5,models:{}},
    schema:settings.pick({port:true,timeoutSeconds:true,baseScale:true,refineScale:true,refineDenoise:true,upscale:true}),
    project(disk) {
      const {models,modelsDir,...publicSettings}=settings.parse(disk);
      return publicSettings;
    },
    editor:{section:'images',title:'ComfyUI 服务',hint:'更改本机连接与渲染参数，保留已配置的模型和工作流。',fields:{
      port:['本机端口',1,65535],timeoutSeconds:['超时（秒）',10,3600],baseScale:['起始倍率',0.01,1,0.01],
      refineScale:['精修倍率',1,2,0.01],refineDenoise:['精修降噪',0,1,0.01],upscale:['放大倍率',1,4,0.01],
    }},
  },
  draw(root) {
    return {...comfyProviders(join(root,'comfyui.json')),help:endpoints=>endpoints.includes('anima')
      ? '\n引用图片时，#anima 尺寸后加 refc 只参考角色，refs 只参考画风，省略则两者都参考。' : ''};
  },
} satisfies ServicePlugin;
