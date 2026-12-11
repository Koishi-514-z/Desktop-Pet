import { ATOMIC_MOTION_CATEGORIES, ATOMIC_MOTIONS, type AtomicMotionName } from '@/live2d/atomic-motions'
import { stripEmotionTags } from '@/utils/emotion-tags'

/**
 * 动作标签：桌宠在回复中插入的、用花括号括起来的原子动作（见 live2d/atomic-motions.ts），
 * 如 {nod}、{head_tilt, smile}。一个标签里可以有几个动作，念到标签所在的位置时同时做出。
 *
 * - 语音：合成前去掉，记下每个标签在这句话中的位置（见 utils/speech-cues.ts），播放到那里时做动作；
 * - 显示：对话框与字幕中与情绪标签一起去掉（见 stripReplyTags）；
 * - 历史：带标签的原文作为之后的对话历史发给模型，模型才会照着继续使用。
 *
 * 情绪标签用方括号（见 utils/emotion-tags.ts），两种标签互不干扰。
 */

/**
 * 回复中可以使用的动作，以及写给模型看的说明（是什么动作、什么时候用）。不在这里的动作不让模型使用：
 * 注视指定位置要给坐标；张嘴、闭嘴会盖过说话时的口型同步；眨眼由自动眨眼负责；向左、向右看对模型来说分不清方向
 */
export const MOTION_TAG_HINTS: Partial<Record<AtomicMotionName, string>> = {
  nod: '点头：同意、肯定、应答',
  double_nod: '连连点头：非常赞同、连声答应',
  shake_head: '摇头：否定、拒绝、无奈',
  head_tilt: '歪头：疑惑、好奇、撒娇卖萌',
  head_lower: '低头：害羞、愧疚、低落',
  head_raise: '抬起头：得意、自信、打起精神',
  head_turn: '把头转向一边：闹别扭、不理人',
  head_recoil: '头往后一缩：吃惊、被吓到、嫌弃',
  head_scan: '左右张望：找东西、四处打量',
  head_sway: '轻轻晃脑袋：轻松愉快、得意洋洋',
  head_drop: '头一下子垂下去：泄气、失望、累坏了',
  head_shiver: '头微微发抖：害怕、冷',

  slow_blink: '慢慢眨一下眼：温柔、安心、困倦',
  wink: '眨一只眼：俏皮、开玩笑',
  close_eyes: '闭上眼睛一会儿：享受、陶醉、平静地回味',
  half_close_eyes: '眼睛半闭：困倦、慵懒、无语',
  squint: '眯眼：怀疑、审视',
  widen_eyes: '睁大眼睛：惊讶、震惊',
  eye_asymmetry: '一只眼眯起：将信将疑',

  look_up: '向上看：回想、想象',
  look_down: '向下看：害羞、沮丧、思索',
  look_away: '移开视线：害羞、心虚、回避',
  eye_scan: '眼睛左右扫视：观察、打量',
  eye_roll: '翻白眼：无语、嫌弃',
  gaze_wander: '视线游移：发呆、走神、心不在焉',

  smile: '微笑：友好、开心、温柔',
  big_smile: '灿烂地笑：非常开心、大笑',
  frown: '嘴角下垂：不高兴、委屈、不满',

  body_turn: '身体转向一边',
  body_tilt: '身体侧倾：好奇地凑过去、撒娇',
  body_raise: '挺起身子：来了精神、骄傲',
  body_lower: '身体往下缩：放松、心虚',
  body_bounce: '身体轻快地弹动：雀跃、兴奋',
  body_sway: '身体左右摇摆：愉快、哼歌、撒娇',
  body_twist: '身体来回扭动：害羞、扭扭捏捏',
  body_shiver: '身体发抖：害怕、冷、激动',
  body_slump: '身体瘫下去：疲惫、泄气',

  think: '望向斜上方、歪头：思考、回想、拿不定主意',
  happy_nod: '笑着连连点头：开心地答应、赞同',
  cheer: '笑着蹦两下：雀跃、欢呼、太好了',
  laugh: '仰头大笑、笑得直颤：哈哈大笑、太好笑了',
  giggle: '别过脸抿着嘴偷笑：窃喜、忍不住笑、坏笑',
  greet: '轻轻一弹、歪头笑着点头：打招呼、你好、欢迎回来',
  playful: '歪头眨一只眼、笑着一弹：俏皮、开玩笑、逗你的',
  act_cute: '低头抬眼、左右摇晃着笑：撒娇、卖萌',
  hum: '闭着眼笑眯眯地摇头晃脑：心情好、哼着歌、悠闲',
  shy: '红着脸躲开视线、偷偷瞄一眼：害羞、被夸奖、不好意思',
  embarrassed: '歪头干笑、视线飘走：尴尬、苦笑、打哈哈',
  smug: '扬起下巴、斜眼笑：得意、骄傲、炫耀',
  determined: '吸口气、用力点头、眼神坚定：加油、交给我、下定决心',
  eager: '凑过来、眼睛发亮、一颠一颠：期待、兴奋、迫不及待',
  curious: '凑过来歪着头盯着看：好奇、感兴趣',
  amazed: '睁大眼睛张着嘴、凑近看：惊叹、哇好厉害',
  surprised: '头往后一缩、睁大眼睛：吃惊、没想到',
  puzzled: '歪头、眯起一只眼：疑惑、听不懂、怀疑',
  listen: '歪头、慢眨眼、轻轻点头：认真倾听、体贴地回应',
  comfort: '缓缓歪头点头、温柔地笑：安慰、没关系的、我在呢',
  bow: '弯腰低头鞠一躬：谢谢、拜托了、郑重地致意',
  apologize: '低下头、怯怯地抬眼看你：道歉、对不起、做错事了',
  relieved: '吸一口气再呼出来、露出微笑：松了口气、安心',
  shrug: '耸肩、歪头、挑眉：无所谓、没办法、谁知道呢',
  sigh: '深吸一口气再垮下去：叹气、无奈、好累',
  deflated: '头一下子垂下去、身子塌下来：泄气、失望、累坏了',
  sad: '慢慢垂下头和视线：难过、伤心、失落',
  pout: '低头抬眼、撅着嘴晃脑袋：委屈、小小地抗议、求安慰',
  sulk: '扭过头去不看人、又偷瞄一眼：闹别扭、生闷气',
  hmph: '闭眼扬起下巴把头甩开、偷睁一只眼：傲娇、才不是呢',
  angry: '皱眉瞪着你、气得发抖：生气、气呼呼',
  refuse: '闭眼连连摇头、撇嘴：拒绝、不行、不要',
  nervous: '眼睛乱瞟、身子发紧发抖：紧张、慌张、手足无措',
  scared: '缩起身子、慌张地四下看、发抖：害怕、被吓到',
  drowsy: '眼皮打架、头一点一点：犯困、想睡觉',
  yawn: '张大嘴仰头打个哈欠：困了、无聊、刚睡醒',
}

// 一个标签：花括号中的一个或几个英文动作名（小写字母、下划线），以逗号、顿号、加号或空格隔开，
// 如 {nod}、{head_tilt, smile}。大小写不限，括号内侧可以有空格；不认识的动作名同样算作标签（不显示，也不会做），
// 花括号里有数字、中文等的内容不算
const NAME = String.raw`[a-z][a-z_-]*`
const TAG_PATTERN = String.raw`\{\s*(${NAME}(?:(?:\s*[,，、+]\s*|\s+)${NAME})*)\s*\}`

/** 匹配一个动作标签，捕获花括号中的内容（交给 parseMotionTag） */
export const MOTION_TAG_REGEX = new RegExp(TAG_PATTERN, 'i')

// 去掉标签时连同两边的空格一起去掉（见 stripMotionTags）
const STRIP_REGEX = new RegExp(String.raw`[ \t]*${TAG_PATTERN}[ \t]*`, 'gi')

// 流式输出时文本末尾尚未接收完整的标签，如 "{"、"{head_ti"、"{nod, sm"
const PARTIAL_TAG_AT_END_REGEX = /\{[\sa-z_\-,，、+]*$/i

/** 标签中的动作：统一为小写，只保留可以使用的动作（见 MOTION_TAG_HINTS），不重复 */
export function parseMotionTag(content: string): AtomicMotionName[] {
  const names = content
    .split(/[\s,，、+]+/)
    .map((name) => name.toLowerCase().replace(/-/g, '_'))
    .filter((name): name is AtomicMotionName => Object.hasOwn(MOTION_TAG_HINTS, name))
  return [...new Set(names)]
}

/**
 * 去掉文本中的动作标签。标签两边原本都有空格时（如英文 "Sure {nod} let's go"）留下一个空格，否则连同空格一起去掉。
 * streaming 为 true 时，一并去掉末尾还没接收完整的半截标签
 */
export function stripMotionTags(text: string, streaming = false): string {
  let result = text.replace(STRIP_REGEX, (match: string, _content: string, offset: number, whole: string) => {
    const spaced = /^[ \t]/.test(match) && /[ \t]$/.test(match)
    const inside = offset > 0 && offset + match.length < whole.length
    return spaced && inside ? ' ' : ''
  })
  if (streaming) result = result.replace(PARTIAL_TAG_AT_END_REGEX, '')
  return result
}

/** 去掉情绪标签与动作标签，供对话框、字幕显示等使用；streaming 为 true 时一并去掉末尾的半截标签 */
export function stripReplyTags(text: string, streaming = false): string {
  return stripMotionTags(stripEmotionTags(text, streaming), streaming)
}

/** 念出来的大致字数：不算标签与空白（标点会带来停顿，算在内） */
export function spokenLength(text: string): number {
  return stripReplyTags(text).replace(/\s/g, '').length
}

/** 系统提示词中的动作列表：按类别列出每个动作与说明 */
export function formatMotionTagList(): string {
  return ATOMIC_MOTION_CATEGORIES
    .map((category) => {
      const lines = (Object.keys(MOTION_TAG_HINTS) as AtomicMotionName[])
        .filter((name) => ATOMIC_MOTIONS[name].category === category.id)
        .map((name) => `- ${name}：${MOTION_TAG_HINTS[name]}`)
      return lines.length ? `${category.label}：\n${lines.join('\n')}` : ''
    })
    .filter(Boolean)
    .join('\n\n')
}
