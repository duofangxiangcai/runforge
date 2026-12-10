import { it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import PageHeader from './PageHeader.vue'

it('renders the title only when no subtitle or actions are given', () => {
  const w = mount(PageHeader, { props: { title: 'Users' } })
  expect(w.find('h2').text()).toBe('Users')
  expect(w.find('.subtitle').exists()).toBe(false)
  expect(w.find('.page-head__actions').exists()).toBe(false)
})

it('renders the subtitle and the actions slot', () => {
  const w = mount(PageHeader, {
    props: { title: 'Users', subtitle: 'Who can sign in' },
    slots: { actions: '<button class="a">Add</button>' },
  })
  expect(w.find('.subtitle').text()).toBe('Who can sign in')
  expect(w.find('.page-head__actions .a').exists()).toBe(true)
})
