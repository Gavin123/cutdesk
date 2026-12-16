import { ID_PREFIXES } from '@cutdesk/shared';
import { createEntityId } from '../db/client.js';
import {
  assetRelations,
  assets,
  assetWardrobes,
  episodes,
  projects,
  scenes,
  shotAssetRefs,
  shots,
} from '../db/schema/index.js';
import type { CutDeskAppDeps } from './types.js';

export interface BuiltinSampleSeedResult {
  projectId: string;
  title: string;
  episodeId: string;
  assetCount: number;
  shotCount: number;
}

/** 写入内置可交互演示样片剧目《青云问剑（内置演示样片）》，完整展示四维一致性生产图谱 */
export function seedBuiltinSampleProject(deps: CutDeskAppDeps): BuiltinSampleSeedResult {
  const now = new Date().toISOString();
  const projectId = createEntityId(ID_PREFIXES.project);
  const heroId = createEntityId(ID_PREFIXES.asset);
  const heroineId = createEntityId(ID_PREFIXES.asset);
  const hallSceneAssetId = createEntityId(ID_PREFIXES.asset);
  const heroWardrobeId = createEntityId(ID_PREFIXES.wardrobe);
  const episodeId = createEntityId(ID_PREFIXES.episode);
  const scene1Id = createEntityId(ID_PREFIXES.scene);
  const scene2Id = createEntityId(ID_PREFIXES.scene);
  const shot1Id = createEntityId(ID_PREFIXES.shot);
  const shot2Id = createEntityId(ID_PREFIXES.shot);
  const shot3Id = createEntityId(ID_PREFIXES.shot);
  const shot4Id = createEntityId(ID_PREFIXES.shot);
  const title = '青云问剑（内置演示样片）';

  deps.sqlite.transaction(() => {
    deps.db
      .insert(projects)
      .values({
        id: projectId,
        title,
        aspectRatio: '16:9',
        visualStylePreset: '国风电影级写实光影，冷月青石与暖色灯笼对比',
        storyBibleJson: JSON.stringify({
          genre: '古风仙侠短剧',
          logline: '雨夜青云大殿，青年剑客陆小凡与师妹苏灵儿在宗门变故前立誓守护剑谱。',
        }),
        isSample: true,
        revision: 0,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    deps.db
      .insert(assets)
      .values([
        {
          id: heroId,
          projectId,
          assetType: 'character',
          name: '陆小凡',
          semanticTag: '陆小凡',
          portraitGenPrompt:
            '单人正面全身纯净白底照，22岁古风青年剑客，高束黑发，剑眉星目，身着藏青织银道袍与皮质护腕，均匀柔和影棚白光，无文字无拼格',
          continuityBrief: '藏青劲装青年剑客',
          portraitEpoch: 0,
          metaJson: '{}',
          revision: 0,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: heroineId,
          projectId,
          assetType: 'character',
          name: '苏灵儿',
          semanticTag: '苏灵儿',
          portraitGenPrompt:
            '单人正面全身纯净白底照，20岁古风女弟子，淡月白罗裙配青玉腰佩，清冷灵动，均匀柔和影棚白光，无文字无拼格',
          continuityBrief: '月白罗裙女剑修',
          portraitEpoch: 0,
          metaJson: '{}',
          revision: 0,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: hallSceneAssetId,
          projectId,
          assetType: 'scene',
          name: '青云大殿广场',
          semanticTag: '青云大殿广场',
          portraitGenPrompt:
            '无人空镜，山巅古风青云大殿与湿润青石广场，廊下暖黄灯笼与夜雨冷月交映，建筑结构清晰，留出中景表演空间',
          continuityBrief: '雨夜青石大殿广场',
          portraitEpoch: 0,
          metaJson: '{}',
          revision: 0,
          createdAt: now,
          updatedAt: now,
        },
      ])
      .run();

    deps.db
      .insert(assetWardrobes)
      .values({
        id: heroWardrobeId,
        assetId: heroId,
        name: '雨夜战损披风装',
        promptText: '沿用陆小凡主定妆五官，外披湿润深墨斗篷，衣摆沾染雨水，单人正面纯净白底全身照',
        epoch: 0,
        isDefault: true,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    deps.db
      .insert(assetRelations)
      .values({
        id: createEntityId(ID_PREFIXES.assetRelation),
        projectId,
        sourceAssetId: heroId,
        targetAssetId: heroineId,
        relationLabel: '同门师兄妹 · 患难与共',
        metaJson: '{}',
        createdAt: now,
      })
      .run();

    deps.db
      .insert(episodes)
      .values({
        id: episodeId,
        projectId,
        episodeNo: 1,
        title: '第 1 集 · 雨夜试剑',
        rawScript:
          '【第一场 外 · 青云大殿广场 · 雨夜】\n冷雨倾盆，@陆小凡 独站石阶尽头。@苏灵儿 提灯奔来，将青玉剑穗递入他手中。\n苏灵儿：山门阵眼已破，这一战你不可独行。\n陆小凡拔剑出鞘，剑鸣震落廊檐雨珠：那就并肩破阵！',
        status: 'producing',
        revision: 0,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    deps.db
      .insert(scenes)
      .values([
        {
          id: scene1Id,
          episodeId,
          sceneNo: 1,
          title: '青云大殿广场 · 雨夜对峙',
          sceneAssetId: hallSceneAssetId,
          timeOfDay: 'rain_night',
          lightingMood: '冷月青灰暴雨主调，廊下暖橘灯笼勾勒人物轮廓光',
          defaultWardrobeMapJson: JSON.stringify({ [heroId]: heroWardrobeId }),
          createdAt: now,
          updatedAt: now,
        },
        {
          id: scene2Id,
          episodeId,
          sceneNo: 2,
          title: '石阶拔剑 · 并肩迎敌',
          sceneAssetId: hallSceneAssetId,
          timeOfDay: 'rain_night',
          lightingMood: '冷蓝剑气高光与雨幕反光',
          defaultWardrobeMapJson: JSON.stringify({ [heroId]: heroWardrobeId }),
          createdAt: now,
          updatedAt: now,
        },
      ])
      .run();

    deps.db
      .insert(shots)
      .values([
        {
          id: shot1Id,
          episodeId,
          sceneId: scene1Id,
          shotNo: 1,
          durationSec: 6,
          shotSize: '全景',
          cameraMove: '缓慢推镜',
          spatialBlocking: '画面中央偏左 @陆小凡 背对镜头望向殿门',
          visualPrompt: '暴雨夜色中的 #青云大殿广场，@陆小凡 孤身立于湿润青石阶尽头，斗篷随狂风翻飞',
          dialogueLinesJson: '[]',
          continuityMode: 'independent',
          continuityStatus: 'ok',
          createdAt: now,
          updatedAt: now,
        },
        {
          id: shot2Id,
          episodeId,
          sceneId: scene1Id,
          shotNo: 2,
          durationSec: 6,
          shotSize: '中景',
          cameraMove: '横向跟拍',
          spatialBlocking: '左侧前景 @陆小凡 侧身回头，右侧中景 @苏灵儿 提灯疾步靠近',
          visualPrompt: '在 #青云大殿广场 石阶上，@苏灵儿 提着暖色纸灯穿过雨幕奔向 @陆小凡，递出青玉剑穗',
          dialogueLinesJson: JSON.stringify([
            {
              lineId: 'dl_1',
              characterAssetId: heroineId,
              speakerName: '苏灵儿',
              text: '山门阵眼已破，这一战你不可独行。',
            },
          ]),
          continuityMode: 'chain_prev_tail',
          continuityStatus: 'ok',
          tailFrameFromShotId: shot1Id,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: shot3Id,
          episodeId,
          sceneId: scene2Id,
          shotNo: 3,
          durationSec: 5,
          shotSize: '特写',
          cameraMove: '急推定格',
          spatialBlocking: '居中特写 @陆小凡 握剑右手与坚毅眼神',
          visualPrompt: '@陆小凡 拇指顶开剑格，寒光一闪长剑出鞘，震散周围飘落的雨滴',
          dialogueLinesJson: JSON.stringify([
            {
              lineId: 'dl_2',
              characterAssetId: heroId,
              speakerName: '陆小凡',
              text: '那就并肩破阵！',
            },
          ]),
          continuityMode: 'chain_prev_tail',
          continuityStatus: 'ok',
          tailFrameFromShotId: shot2Id,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: shot4Id,
          episodeId,
          sceneId: scene2Id,
          shotNo: 4,
          durationSec: 8,
          shotSize: '中全景',
          cameraMove: '低角度仰拍环绕',
          spatialBlocking: '画面左侧 @陆小凡 持剑在前，右侧半步后 @苏灵儿 掐诀护翼',
          visualPrompt: '在 #青云大殿广场 暴雨中，@陆小凡 与 @苏灵儿 并肩迎向殿门外涌来的黑雾，剑气破开雨幕',
          dialogueLinesJson: '[]',
          continuityMode: 'independent',
          continuityStatus: 'ok',
          createdAt: now,
          updatedAt: now,
        },
      ])
      .run();

    deps.db
      .insert(shotAssetRefs)
      .values([
        { id: createEntityId(ID_PREFIXES.shotAssetRef), shotId: shot1Id, assetId: hallSceneAssetId, slotRole: 'scene_env' },
        { id: createEntityId(ID_PREFIXES.shotAssetRef), shotId: shot1Id, assetId: heroId, wardrobeId: heroWardrobeId, slotRole: 'character_look' },
        { id: createEntityId(ID_PREFIXES.shotAssetRef), shotId: shot2Id, assetId: hallSceneAssetId, slotRole: 'scene_env' },
        { id: createEntityId(ID_PREFIXES.shotAssetRef), shotId: shot2Id, assetId: heroId, wardrobeId: heroWardrobeId, slotRole: 'character_look' },
        { id: createEntityId(ID_PREFIXES.shotAssetRef), shotId: shot2Id, assetId: heroineId, slotRole: 'character_look' },
        { id: createEntityId(ID_PREFIXES.shotAssetRef), shotId: shot3Id, assetId: heroId, wardrobeId: heroWardrobeId, slotRole: 'character_look' },
        { id: createEntityId(ID_PREFIXES.shotAssetRef), shotId: shot4Id, assetId: hallSceneAssetId, slotRole: 'scene_env' },
        { id: createEntityId(ID_PREFIXES.shotAssetRef), shotId: shot4Id, assetId: heroId, wardrobeId: heroWardrobeId, slotRole: 'character_look' },
        { id: createEntityId(ID_PREFIXES.shotAssetRef), shotId: shot4Id, assetId: heroineId, slotRole: 'character_look' },
      ])
      .run();
  })();

  deps.sseHub.publish(
    {
      type: 'entity.updated',
      projectId,
      entityType: 'project',
      entityId: projectId,
      operation: 'created',
      revision: 0,
    },
    projectId,
  );

  return { projectId, title, episodeId, assetCount: 3, shotCount: 4 };
}
