import { ConnectionState } from 'livekit-client'
import core, { AccountRole, getCurrentAccount, type Ref } from '@hcengineering/core'
import love, { getFreeRoomPlace, MeetingStatus, type Room, type ParticipantInfo, RoomType, isOffice, RoomAccess } from '@hcengineering/love'
import presentation, { getClient } from '@hcengineering/presentation'
import {
  closeMeetingMinutes,
  getLiveKitEndpoint,
  getRoomName,
  liveKitClient,
  loveClient,
  navigateToMeetingMinutes,
  navigateToOfficeDoc
} from './utils'
import { get } from 'svelte/store'
import { infos, myInfo, myOffice, rooms } from './stores'
import { getCurrentEmployee, type Person } from '@hcengineering/contact'
import { getPersonByPersonRef } from '@hcengineering/contact-resources'
import { getMetadata, translate } from '@hcengineering/platform'
import { sendJoinRequest, unsubscribeJoinRequests } from './joinRequests'
import { addNotification, getDateLocale, NotificationSeverity, NotificationToast } from '@hcengineering/ui'
import { getCurrentLanguage } from '@hcengineering/theme'
import { shouldRestoreMeetingPresence } from './meeting-presence-recovery'

export let currentMeetingRoom: Ref<Room> | undefined
let meetingPresence: ParticipantInfo | undefined
let restoringPresence: Ref<ParticipantInfo> | undefined

export function recoverMeetingPresence (info: ParticipantInfo | undefined): boolean {
  if (!liveKitClient.isConnecting && liveKitClient.liveKitRoom.state === ConnectionState.Disconnected) return false
  const room = get(rooms).find((room) => room._id === currentMeetingRoom)
  const sessionId = getMetadata(presentation.metadata.SessionId) ?? null
  if (info !== undefined && info.room === currentMeetingRoom && info.sessionId === sessionId) {
    meetingPresence = { ...info }
  }
  if (info !== undefined && restoringPresence === info._id && room !== undefined &&
    ((info.room === room._id && info.sessionId === sessionId) ||
      (info.room === (get(myOffice)?._id ?? love.ids.Reception) && info.sessionId === null))) return true
  if (!shouldRestoreMeetingPresence(
    meetingPresence, info, currentMeetingRoom, sessionId,
    get(myOffice)?._id ?? love.ids.Reception, room !== undefined
  ) || info === undefined || room === undefined) return false

  restoringPresence = info._id
  const meetingRoom = currentMeetingRoom
  const place = getFreeRoomPlace(room, get(infos).filter((participant) => participant.room === room._id), getCurrentEmployee())
  void getClient().diffUpdate(info, { room: room._id, sessionId, x: place.x, y: place.y }).then(() => {
    if (currentMeetingRoom === meetingRoom) meetingPresence = { ...info, room: room._id, sessionId }
  }).catch((err) => {
    console.error('Failed to restore meeting presence', err)
    if (currentMeetingRoom === meetingRoom) void leaveMeeting()
  }).finally(() => {
    if (restoringPresence === info._id) restoringPresence = undefined
  })
  return true
}

export async function createMeeting (room: Room): Promise<void> {
  if (room.access === RoomAccess.DND) return

  const me = getCurrentEmployee()
  const currentPerson = await getPersonByPersonRef(me)

  if (isOffice(room) && room.person !== currentPerson?._id) {
    sendJoinRequest(room._id)
    return
  }

  const client = getClient()
  const meeting = await client.findOne(love.class.MeetingMinutes, {
    attachedTo: room._id,
    status: MeetingStatus.Active
  })

  if (meeting !== undefined) {
    await joinMeeting(room)
    return
  }

  await createMeetingDocument(room)
  await connectToMeeting(room)
}

// Called when the room changes under an active call without the user having asked for it (expelled)
export async function leaveMeetingAfterKick (): Promise<void> {
  await leaveMeeting(true)
  const message = await translate(love.string.Kicked, {}, getCurrentLanguage())
  addNotification(message, '', NotificationToast, { title: message, severity: NotificationSeverity.Warning }, NotificationSeverity.Warning)
}

export async function leaveMeeting (alreadyMoved: boolean = false): Promise<void> {
  currentMeetingRoom = undefined
  meetingPresence = undefined
  restoringPresence = undefined
  liveKitClient.cancelRecovery()
  const client = getClient()
  const currentParticipationInfo = alreadyMoved ? undefined : get(myInfo)
  const office = get(myOffice)
  if (currentParticipationInfo !== undefined && office === undefined) {
    await client.update(currentParticipationInfo, { room: love.ids.Reception, x: 0, y: 0 })
  } else if (currentParticipationInfo !== undefined && office !== undefined) {
    if (currentParticipationInfo.room !== office._id) {
      await client.update(currentParticipationInfo, { room: office._id, x: 0, y: 0 })
    } else {
      // kick all participants in case of own office
      const allRooms = get(rooms)
      const participantsInfo = get(infos)
      const otherParticipants = participantsInfo.filter((p) => p.room === office._id && p !== currentParticipationInfo)
      for (const participantInfo of otherParticipants) {
        const participantOffice = allRooms.find((r) => isOffice(r) && r.person === participantInfo.person)
        await client.update(participantInfo, { room: participantOffice?._id ?? love.ids.Reception, x: 0, y: 0 })
      }
    }
  }
  await liveKitClient.disconnect()
  await unsubscribeJoinRequests()
  closeMeetingMinutes()
  currentMeetingRoom = undefined
}

export async function joinMeeting (room: Room): Promise<void> {
  if (room.access === RoomAccess.DND) return

  const isGuest = getCurrentAccount().role === AccountRole.DocGuest
  if (room.access === RoomAccess.Knock || isOffice(room) || isGuest) {
    sendJoinRequest(room._id)
    return
  }

  await connectToMeeting(room)
}

export async function joinOrCreateMeetingByInvite (roomId: Ref<Room>): Promise<void> {
  if (
    currentMeetingRoom === roomId &&
    (liveKitClient.isConnecting || liveKitClient.liveKitRoom.state !== ConnectionState.Disconnected)
  ) return

  const client = getClient()
  const room = getRoomById(roomId)

  if (room === undefined) return

  const meeting = await client.findOne(love.class.MeetingMinutes, {
    attachedTo: room._id,
    status: MeetingStatus.Active
  })
  if (meeting === undefined) {
    await createMeetingDocument(room)
  }

  await connectToMeeting(room)
}

export async function kick (person: Ref<Person>, room: Ref<Room>): Promise<void> {
  if (person === get(myInfo)?.person || room === love.ids.Reception) return
  const client = getClient()
  const allRooms = get(rooms)
  const sourceRoom = await client.findOne(love.class.Room, { _id: room })
  if (sourceRoom === undefined || (isOffice(sourceRoom) && sourceRoom.person === person)) return
  const canKick = [AccountRole.Owner, AccountRole.Maintainer].includes(getCurrentAccount().role) ||
    (isOffice(sourceRoom) && sourceRoom.person === get(myInfo)?.person)
  if (!canKick) return
  const participantInfo = await client.findOne(love.class.ParticipantInfo, { person, room })
  if (participantInfo === undefined) return
  const participantOffice = allRooms.find((r) => isOffice(r) && r.person === person && r._id !== room)
  await client.update(participantInfo, { room: participantOffice?._id ?? love.ids.Reception, x: 0, y: 0 })
}

export async function muteParticipant (person: Ref<Person>, room: Ref<Room>): Promise<void> {
  if (person === get(myInfo)?.person) return
  const target = get(rooms).find((r) => r._id === room)
  if (target === undefined) return
  const canMute = [AccountRole.Owner, AccountRole.Maintainer].includes(getCurrentAccount().role) ||
    (isOffice(target) && target.person === get(myInfo)?.person)
  if (!canMute) return
  try {
    await loveClient.muteParticipant(target, person)
  } catch (err) {
    console.error(err)
  }
}

async function connectToMeeting (room: Room): Promise<void> {
  if (getCurrentAccount().role === AccountRole.ReadOnlyGuest) return
  if (
    currentMeetingRoom === room._id &&
    (liveKitClient.isConnecting || liveKitClient.liveKitRoom.state !== ConnectionState.Disconnected)
  ) return

  if (currentMeetingRoom !== undefined) {
    await leaveMeeting()
  }

  currentMeetingRoom = room._id

  await navigateToOfficeDoc(room)
  await moveToMeetingRoom(room)
  recoverMeetingPresence(get(myInfo))

  try {
    const token = await loveClient.getRoomToken(room)
    const wsURL = getLiveKitEndpoint()
    await liveKitClient.connect(wsURL, token, room.type === RoomType.Video, async () => await loveClient.getRoomToken(room))
    await navigateToMeetingMinutes(room)
  } catch (err) {
    console.error(err)
    await leaveMeeting()
  }
}

async function moveToMeetingRoom (room: Room): Promise<void> {
  const me = getCurrentEmployee()
  const currentPerson = await getPersonByPersonRef(me)
  const client = getClient()
  const myParticipation = get(myInfo)
  if (myParticipation?.room === room._id) return
  if (room === undefined || currentPerson == null) return
  const roomParticipants = get(infos).filter((p) => p.room === room._id)
  const place = getFreeRoomPlace(room, roomParticipants, me)
  const sessionId = getMetadata(presentation.metadata.SessionId) ?? null

  const currentInfo = get(myInfo)
  if (currentInfo !== undefined) {
    await client.diffUpdate(currentInfo, {
      x: place.x,
      y: place.y,
      room: room._id,
      sessionId
    })
    meetingPresence = { ...currentInfo, room: room._id, sessionId }
  } else {
    await client.createDoc(love.class.ParticipantInfo, core.space.Workspace, {
      x: place.x,
      y: place.y,
      room: room._id,
      person: currentPerson._id,
      name: currentPerson.name,
      account: getCurrentAccount().uuid,
      sessionId
    })
  }
}

async function createMeetingDocument (room: Room): Promise<void> {
  const client = getClient()
  await client.createDoc(love.class.MeetingMinutes, core.space.Workspace, {
    description: null,
    attachedTo: room._id,
    status: MeetingStatus.Active,
    title: await getNewMeetingTitle(room),
    attachedToClass: love.class.Room,
    collection: 'meetings'
  })
}

async function getNewMeetingTitle (room: Room): Promise<string> {
  const date = new Date()
    .toLocaleDateString(getDateLocale(), {
      day: 'numeric',
      month: 'long',
      year: 'numeric'
    })
  return `${await getRoomName(room)} ${date}`
}

function getRoomById (roomId: Ref<Room>): Room | undefined {
  const allRooms = get(rooms)
  return allRooms.find((p) => p._id === roomId)
}
