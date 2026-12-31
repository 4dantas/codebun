use super::{Atoms, XResult};
use std::collections::HashMap;
use std::time::{Duration, Instant};
use x11rb::connection::Connection;
use x11rb::errors::ReplyError;
use x11rb::protocol::xproto::{
    self, Atom, AtomEnum, ChangeWindowAttributesAux, ConnectionExt as _, CreateWindowAux,
    EventMask, PropMode, Property, PropertyNotifyEvent, SelectionNotifyEvent,
    SelectionRequestEvent, Window, WindowClass,
};
use x11rb::rust_connection::RustConnection;
use x11rb::wrapper::ConnectionExt as _;
use x11rb::{COPY_DEPTH_FROM_PARENT, CURRENT_TIME, NONE};

const SELECTION_CHUNK: usize = 48 * 1024;
const OFFER_LIFETIME: Duration = Duration::from_secs(3);
const TRANSFER_TIMEOUT: Duration = Duration::from_secs(3);
const MAX_SELECTION_TRANSFERS: usize = 8;

struct Offer {
    recipient: u32,
    expires: Instant,
}

struct SelectionTransfer {
    text: Vec<u8>,
    offset: usize,
    target: Atom,
    expires: Instant,
}

pub(super) struct Clipboard {
    window: Window,
    text: Vec<u8>,
    offer: Option<Offer>,
    has_delivered: bool,
    transfers: HashMap<(Window, Atom), SelectionTransfer>,
}

impl Clipboard {
    pub(super) fn new(connection: &RustConnection, root: Window) -> XResult<Self> {
        let window = connection.generate_id()?;
        connection
            .create_window(
                COPY_DEPTH_FROM_PARENT,
                window,
                root,
                0,
                0,
                1,
                1,
                0,
                WindowClass::INPUT_ONLY,
                0,
                &CreateWindowAux::new(),
            )?
            .check()?;
        Ok(Self {
            window,
            text: Vec::new(),
            offer: None,
            has_delivered: false,
            transfers: HashMap::new(),
        })
    }

    pub(super) fn offer(
        &mut self,
        connection: &RustConnection,
        atoms: &Atoms,
        text: String,
        recipient: u32,
    ) -> XResult<()> {
        self.text = text.into_bytes();
        self.offer = Some(Offer {
            recipient,
            expires: Instant::now() + OFFER_LIFETIME,
        });
        self.has_delivered = false;
        self.transfers.clear();
        connection
            .set_selection_owner(self.window, atoms.CLIPBOARD, CURRENT_TIME)?
            .check()?;
        connection
            .set_selection_owner(self.window, AtomEnum::PRIMARY.into(), CURRENT_TIME)?
            .check()?;
        Ok(())
    }

    pub(super) fn forget_expired_offer(&mut self) {
        if self
            .offer
            .as_ref()
            .is_some_and(|offer| offer.expires <= Instant::now())
        {
            self.offer = None;
            self.text = Vec::new();
        }
    }

    pub(super) fn has_delivered(&self) -> bool {
        self.has_delivered && self.transfers.is_empty()
    }

    pub(super) fn answer_request(
        &mut self,
        connection: &RustConnection,
        atoms: &Atoms,
        request: SelectionRequestEvent,
        program: Option<u32>,
    ) -> XResult<()> {
        let requestor = request.requestor;
        let can_supply = self
            .offer
            .as_ref()
            .is_some_and(|offer| program == Some(offer.recipient));
        let supplied = self.supply_selection(connection, atoms, request, can_supply);
        self.forget_closed_requestor(requestor, supplied)
    }

    fn forget_closed_requestor(&mut self, requestor: Window, supplied: XResult<()>) -> XResult<()> {
        let Err(error) = supplied else { return Ok(()) };
        if !is_request_error(error.as_ref()) {
            return Err(error);
        }
        self.transfers.retain(|(window, _), _| *window != requestor);
        Ok(())
    }

    fn supply_selection(
        &mut self,
        connection: &RustConnection,
        atoms: &Atoms,
        request: SelectionRequestEvent,
        can_supply: bool,
    ) -> XResult<()> {
        let property = if request.property == NONE {
            request.target
        } else {
            request.property
        };
        let supplied = if !can_supply {
            NONE
        } else if request.target == atoms.TARGETS {
            connection
                .change_property32(
                    PropMode::REPLACE,
                    request.requestor,
                    property,
                    AtomEnum::ATOM,
                    &[atoms.TARGETS, atoms.UTF8_STRING, atoms.TEXT],
                )?
                .check()?;
            property
        } else if request.target == atoms.UTF8_STRING || request.target == atoms.TEXT {
            if self.send_text(connection, atoms, request.requestor, property)? {
                property
            } else {
                NONE
            }
        } else {
            NONE
        };
        let event = SelectionNotifyEvent {
            response_type: xproto::SELECTION_NOTIFY_EVENT,
            sequence: 0,
            time: request.time,
            requestor: request.requestor,
            selection: request.selection,
            target: request.target,
            property: supplied,
        };
        connection
            .send_event(false, request.requestor, EventMask::NO_EVENT, event)?
            .check()?;
        Ok(())
    }

    fn send_text(
        &mut self,
        connection: &RustConnection,
        atoms: &Atoms,
        window: Window,
        property: Atom,
    ) -> XResult<bool> {
        if self.text.len() <= SELECTION_CHUNK {
            connection
                .change_property8(
                    PropMode::REPLACE,
                    window,
                    property,
                    atoms.UTF8_STRING,
                    &self.text,
                )?
                .check()?;
            self.has_delivered = true;
            return Ok(true);
        }
        let now = Instant::now();
        self.transfers.retain(|_, transfer| transfer.expires > now);
        if self.transfers.len() == MAX_SELECTION_TRANSFERS {
            return Ok(false);
        }
        connection
            .change_window_attributes(
                window,
                &ChangeWindowAttributesAux::new().event_mask(EventMask::PROPERTY_CHANGE),
            )?
            .check()?;
        connection
            .change_property32(
                PropMode::REPLACE,
                window,
                property,
                atoms.INCR,
                &[self.text.len() as u32],
            )?
            .check()?;
        self.transfers.insert(
            (window, property),
            SelectionTransfer {
                offset: 0,
                text: self.text.clone(),
                target: atoms.UTF8_STRING,
                expires: now + TRANSFER_TIMEOUT,
            },
        );
        Ok(true)
    }

    pub(super) fn continue_transfer(
        &mut self,
        connection: &RustConnection,
        change: PropertyNotifyEvent,
    ) -> XResult<()> {
        if change.state != Property::DELETE {
            return Ok(());
        }
        let continued = self.send_next_chunk(connection, change);
        self.forget_closed_requestor(change.window, continued)
    }

    fn send_next_chunk(
        &mut self,
        connection: &RustConnection,
        change: PropertyNotifyEvent,
    ) -> XResult<()> {
        let key = (change.window, change.atom);
        if let Some(transfer) = self.transfers.get_mut(&key) {
            let end = (transfer.offset + SELECTION_CHUNK).min(transfer.text.len());
            let bytes = &transfer.text[transfer.offset..end];
            connection
                .change_property8(
                    PropMode::REPLACE,
                    change.window,
                    change.atom,
                    transfer.target,
                    bytes,
                )?
                .check()?;
            transfer.offset = end;
            if bytes.is_empty() {
                self.transfers.remove(&key);
                self.has_delivered = true;
            }
        }
        Ok(())
    }
}

fn is_request_error(error: &(dyn std::error::Error + 'static)) -> bool {
    matches!(error.downcast_ref(), Some(ReplyError::X11Error(_)))
}
