<script lang="ts">
  import { Person } from '@hcengineering/contact'
  import { Avatar } from '@hcengineering/contact-resources'
  import { Ref } from '@hcengineering/core'
  import { IconSize } from '@hcengineering/ui'
  import { anonymousPersons } from '../stores'

  export let personRef: Ref<Person>
  export let person: Person | undefined = undefined
  export let name: string
  export let size: IconSize = 'card'
  export let adaptiveName: boolean = false
  export let showStatus: boolean = true

  $: anonymous = $anonymousPersons.has(personRef)
</script>

{#if anonymous}
  <div class="teronAvatar-container teronAvatarSize-{size} anonymous-avatar" aria-hidden="true">
    <svg viewBox="0 0 24 24" fill="currentColor">
      <circle cx="12" cy="8" r="4" />
      <path d="M4 21c0-4.4 3.6-7 8-7s8 2.6 8 7z" />
    </svg>
  </div>
{:else}
  <Avatar {name} {person} {size} {adaptiveName} {showStatus} />
{/if}

<style lang="scss">
  .anonymous-avatar {
    display: flex;
    align-items: flex-end;
    justify-content: center;
    overflow: hidden;
    border-radius: 50%;
    aspect-ratio: 1;
    color: var(--theme-trans-color);
    background-color: var(--theme-button-default);

    svg {
      width: 80%;
      height: 80%;
    }
  }
</style>
