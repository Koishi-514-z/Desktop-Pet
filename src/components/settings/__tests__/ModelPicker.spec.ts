import type { ProviderModel } from '@/stores/providers'
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import ModelPicker from '@/components/settings/ModelPicker.vue'

const MODELS: ProviderModel[] = [
  { id: 'text-embedding-3-small', name: 'text-embedding-3-small' },
  { id: 'BAAI/bge-m3', name: 'BAAI/bge-m3' },
]

describe('ModelPicker', () => {
  it('点开下拉框列出传入的全部模型（带评分），选择后通过 v-model 更新', async () => {
    const wrapper = mount(ModelPicker, { props: { modelValue: '', models: MODELS, ratings: { models: { 'BAAI/bge-m3': 5 } }, label: '知识库使用的向量模型' } })
    const select = wrapper.find('select[aria-label="知识库使用的向量模型"]')
    expect(select.findAll('option').map((option) => option.text())).toEqual(['选择模型', 'text-embedding-3-small', 'BAAI/bge-m3 ★5', '手动输入模型 ID…'])

    await select.setValue('BAAI/bge-m3')
    expect(wrapper.emitted('update:modelValue')).toEqual([['BAAI/bge-m3']])
  })

  it('手动输入：回车后更新，按 Esc 不更新', async () => {
    const wrapper = mount(ModelPicker, { props: { modelValue: 'BAAI/bge-m3', models: MODELS, label: '长期记忆使用的向量模型' } })

    await wrapper.find('select').setValue('__manual-entry__')
    const input = wrapper.find('input[aria-label="长期记忆使用的向量模型"]')
    ;(input.element as HTMLInputElement).value = 'typo'
    await input.trigger('keydown', { key: 'Escape' })
    expect(wrapper.find('input').exists()).toBe(false)
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()

    await wrapper.find('select').setValue('__manual-entry__')
    ;(wrapper.find('input').element as HTMLInputElement).value = 'Qwen/Qwen3-Embedding-8B'
    await wrapper.find('input').trigger('change')
    expect(wrapper.emitted('update:modelValue')).toEqual([['Qwen/Qwen3-Embedding-8B']])
    expect(wrapper.find('select').exists()).toBe(true)
  })

  it('没有模型列表时只显示输入框', () => {
    const wrapper = mount(ModelPicker, { props: { modelValue: 'bge-m3', models: [], label: '知识库使用的向量模型' } })
    expect(wrapper.find('select').exists()).toBe(false)
    expect(wrapper.find('.back-to-list').exists()).toBe(false)
    expect((wrapper.find('input').element as HTMLInputElement).value).toBe('bge-m3')
  })
})
