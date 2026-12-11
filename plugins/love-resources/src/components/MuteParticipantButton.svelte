<script lang="ts">
  import { Person } from '@hcengineering/contact'
  import { AccountRole, getCurrentAccount, Ref } from '@hcengineering/core'
  import { isOffice, Room } from '@hcengineering/love'
  import { ActionIcon } from '@hcengineering/ui'
  import love from '../plugin'
  import { myInfo, rooms } from '../stores'
  import { muteParticipant } from '../meetings'

  export let person: Ref<Person>
  export let room: Ref<Room>
  // True when the participant's microphone is muted (by an admin or by themselves).
  export let muted: boolean = false

  $: participantRoom = $rooms.find((candidate) => candidate._id === room)

  $: canMute = [AccountRole.Owner, AccountRole.Maintainer].includes(getCurrentAccount().role) ||
    (participantRoom !== undefined && isOffice(participantRoom) && participantRoom.person === $myInfo?.person)
</script>

{#if canMute && participantRoom !== undefined && room !== love.ids.Reception && person !== $myInfo?.person}
  <ActionIcon
    size={'small'}
    label={love.string.MuteParticipant}
    icon={love.icon.MicDisabled}
    iconProps={{ fill: muted ? 'var(--bg-negative-default)' : 'var(--theme-dark-color)' }}
    disabled={muted}
    action={() => {
      void muteParticipant(person, room)
    }}
  />
{/if}
